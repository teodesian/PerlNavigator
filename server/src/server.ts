/* Perl Navigator server. See licenses.txt file for licensing and copyright information */

import {
    createConnection,
    TextDocuments,
    Diagnostic,
    ProposedFeatures,
    InitializeParams,
    DidChangeConfigurationNotification,
    TextDocumentSyncKind,
    InitializeResult,
    Location,
    WorkspaceFolder,
    CompletionItem,
    CompletionList,
    TextDocumentPositionParams,
    TextEdit,
    TextDocumentContentChangeEvent,
} from "vscode-languageserver/node";
import { basename } from "path";
import { homedir } from "os";
import { TextDocument } from "vscode-languageserver-textdocument";
import { PublishDiagnosticsParams } from "vscode-languageserver-protocol";

import Uri from "vscode-uri";
import { perlcompile, perlcritic, perlimports, stopCriticWorkers } from "./diagnostics";
import { cleanupTemporaryAssetPath } from "./assets";
import { getDefinition, getAvailableMods } from "./navigation";
import { getSymbols, getWorkspaceSymbols } from "./symbols";
import { NavigatorSettings, PerlDocument, PerlElem, completionElem, ParseType } from "./types";
import { parseDocument } from "./parser";
import { getHover } from "./hover";
import { getCompletions, getCompletionDoc } from "./completion";
import { formatDoc, formatRange } from "./formatting";
import { nLog } from "./utils";
import { startProgress, endProgress } from "./progress";
import { getSignature } from "./signatures";
import { getPerlAssetsPath } from "./assets";

var LRU = require("lru-cache");

// It the editor doesn't request node-ipc, use stdio instead. Make sure this runs before createConnection
if (process.argv.length <= 2) {
    process.argv.push("--stdio");
}

// Create a connection for the server
// Also include all preview / proposed LSP features.
const connection = createConnection(ProposedFeatures.all);

// Whether the last change to each document replaced all of its text, which is
// how a client that edits files whole, rather than as a person types, sends it.
const wholeDocumentChange: Map<string, boolean> = new Map();

// Create a simple text document manager.
const documents: TextDocuments<TextDocument> = new TextDocuments({
    create: TextDocument.create,
    update: (document: TextDocument, changes: TextDocumentContentChangeEvent[], version: number) => {
        wholeDocumentChange.set(document.uri, changes.length > 0 && changes.every((change) => TextDocumentContentChangeEvent.isFull(change)));
        return TextDocument.update(document, changes, version);
    },
});

let hasConfigurationCapability = false;
let hasWorkspaceFolderCapability = false;
let rootUri: string | null = null;


connection.onInitialize(async (params: InitializeParams) => {
    const capabilities = params.capabilities;

    // Does the client support the `workspace/configuration` request?
    // If not, we fall back using global settings.
    hasConfigurationCapability = !!(capabilities.workspace && !!capabilities.workspace.configuration);
    hasWorkspaceFolderCapability = !!(capabilities.workspace && !!capabilities.workspace.workspaceFolders);

    const result: InitializeResult = {
        capabilities: {
            textDocumentSync: TextDocumentSyncKind.Incremental,

            completionProvider: {
                resolveProvider: true,
                triggerCharacters: ["$", "@", "%", "-", ">", ":"],
            },

            definitionProvider: true, // goto definition
            documentSymbolProvider: true, // Outline view and breadcrumbs
            workspaceSymbolProvider: true,
            hoverProvider: true,
            documentFormattingProvider: true,
            documentRangeFormattingProvider: true,
            signatureHelpProvider: {
                // Triggers open signature help, switch to next param, and then close help
                triggerCharacters: ["(", ",", ")"],
            },
        },
    };
    if (hasWorkspaceFolderCapability) {
        result.capabilities.workspace = {
            workspaceFolders: {
                supported: true,
            },
        };
    } else {
        if (params.rootUri) {
            rootUri = params.rootUri;
        }
    }
    await getPerlAssetsPath(); // Ensures assets are unpacked. Should this be in onInitialized?
    return result;
});

connection.onInitialized(() => {
    if (hasConfigurationCapability) {
        // Register for all configuration changes.
        connection.client.register(DidChangeConfigurationNotification.type, undefined);
    }
});

// The global settings, used when the `workspace/configuration` request is not supported by the client.
// Does not happen with the vscode client could happen with other clients.
// The "real" default settings are in the top-level package.json
const defaultSettings: NavigatorSettings = {
    perlPath: "perl",
    perlParams: [],
    enableWarnings: true,
    perlimportsProfile: "",
    perltidyProfile: "",
    perlcriticProfile: "",
    perlcriticEnabled: true,
    perlcriticSeverity: undefined,
    perlcriticTheme: undefined,
    perlcriticExclude: undefined,
    perlcriticInclude: undefined,
    perlcriticMessageFormat: "%m",
    perlcriticProfileSearch: true,
    perlcriticWorker: true,
    perlcriticTierBudgetMs: 100,
    perlimportsLintEnabled: false,
    perlimportsTidyEnabled: false,
    perltidyEnabled: true,
    perlCompileEnabled: true,
    perlEnv: undefined,
    perlEnvAdd: true,
    severity5: "warning",
    severity4: "info",
    severity3: "hint",
    severity2: "hint",
    severity1: "hint",
    includePaths: [],
    includeLib: true,
    logging: true,
    enableProgress: false,
};

let globalSettings: NavigatorSettings = defaultSettings;

// Cache the settings of all open documents
const documentSettings: Map<string, NavigatorSettings> = new Map();

// Store recent critic diags to prevent blinking of diagnostics
const documentDiags: Map<string, Diagnostic[]> = new Map();

// Store recent compilation diags to prevent old diagnostics from resurfacing
const documentCompDiags: Map<string, Diagnostic[]> = new Map();

// My ballpark estimate is that 350k symbols will be about 35MB. Huge map, but a reasonable limit.
const navSymbols = new LRU({
    max: 350000,
    length: function (value: PerlDocument, key: string) {
        return value.elems.size;
    },
});

const timers: Map<string, NodeJS.Timeout> = new Map();

// The version of each document that was checked last, and the check that is
// running for it.
const checkedVersions: Map<string, number> = new Map();
const runningChecks: Map<string, AbortController> = new Map();

// Keep track of modules available for import. Building this is a slow operations and varies based on workspace settings, not documents
const availableMods: Map<string, Map<string, string>> = new Map();
let modCacheBuilt: boolean = false;

async function rebuildModCache() {
    const allDocs = documents.all();
    if (allDocs.length > 0) {
        modCacheBuilt = true;
        dispatchForMods(allDocs[allDocs.length - 1]); // Rebuild with recent file
    }
    return;
}

async function buildModCache(textDocument: TextDocument) {
    if (!modCacheBuilt) {
        modCacheBuilt = true; // Set true first to prevent other files from building concurrently.
        dispatchForMods(textDocument);
    }
    return;
}

async function dispatchForMods(textDocument: TextDocument) {
    // BIG TODO: Resolution of workspace settings? How to do? Maybe build a hash of all include paths.
    const settings = await getDocumentSettings(textDocument.uri);
    const workspaceFolders = await getWorkspaceFoldersSafe();
    const newMods = await getAvailableMods(workspaceFolders, settings);
    availableMods.set("default", newMods);
    return;
}

async function getWorkspaceFoldersSafe(): Promise<WorkspaceFolder[]> {
    if (hasWorkspaceFolderCapability) {
        try {
            const workspaceFolders = await connection.workspace.getWorkspaceFolders();
            if (!workspaceFolders) {
                return [];
            } else {
                return workspaceFolders;
            }
        } catch (error) {
            return [];
        }
    } else {
        if (rootUri) {
            const dummyFolder: WorkspaceFolder = {
                uri: rootUri,
                name: rootUri,
            };
            return [dummyFolder];
        } else {
            return [];
        }
    }
}

function expandTildePaths(paths: string, settings: NavigatorSettings): string {
    const path = paths;
    // Consider that this not a Windows feature,
    // so, Windows "%USERPROFILE%" currently is ignored (and rarely used).
    if (path.startsWith("~/")) {
        const newPath = homedir() + path.slice(1);
        nLog("Expanding tilde path '" + path + "' to '" + newPath + "'", settings);
        return newPath;
    } else {
        return path;
    }
}

async function getDocumentSettings(resource: string): Promise<NavigatorSettings> {
    if (!hasConfigurationCapability) {
        return globalSettings;
    }
    let result = documentSettings.get(resource);
    if (!result) {
        result = await connection.workspace.getConfiguration({
            scopeUri: resource,
            section: "perlnavigator",
        });
        if (!result) return globalSettings;
        const resolvedSettings = { ...globalSettings, ...result };

        if(resolvedSettings.includePaths) {
            resolvedSettings.includePaths = resolvedSettings.includePaths.map((path: string) => expandTildePaths(path, resolvedSettings));
        }
        if(resolvedSettings.perlPath) {
            resolvedSettings.perlPath = expandTildePaths(resolvedSettings.perlPath, resolvedSettings);
        }
        if(resolvedSettings.perlimportsProfile) {
            resolvedSettings.perlimportsProfile = expandTildePaths(resolvedSettings.perlimportsProfile, resolvedSettings);
        }
        if(resolvedSettings.perltidyProfile) {
            resolvedSettings.perltidyProfile = expandTildePaths(resolvedSettings.perltidyProfile, resolvedSettings);
        }
        if(resolvedSettings.perlcriticProfile) {
            resolvedSettings.perlcriticProfile = expandTildePaths(resolvedSettings.perlcriticProfile, resolvedSettings);
        }
        if(resolvedSettings.perlEnv) {
            resolvedSettings.perlEnv = Object.fromEntries(Object.entries(resolvedSettings.perlEnv).map(([key, value]) => [key, expandTildePaths(value, resolvedSettings)]));
        }

        documentSettings.set(resource, resolvedSettings);
        return resolvedSettings;
    }
    return result;
}

// Only keep settings for open documents
documents.onDidClose((e) => {
    const timer = timers.get(e.document.uri);
    if (timer) clearTimeout(timer);
    timers.delete(e.document.uri);
    runningChecks.get(e.document.uri)?.abort();
    runningChecks.delete(e.document.uri);
    checkedVersions.delete(e.document.uri);
    wholeDocumentChange.delete(e.document.uri);
    documentSettings.delete(e.document.uri);
    documentDiags.delete(e.document.uri);
    documentCompDiags.delete(e.document.uri);
    navSymbols.del(e.document.uri);
    connection.sendDiagnostics({ uri: e.document.uri, diagnostics: [] });
});

documents.onDidOpen((change) => {
    checkDocument(change.document);
    buildModCache(change.document);
});

documents.onDidSave((change) => {
    checkDocument(change.document);
});

documents.onDidChangeContent((change) => {
    // A change that replaces the whole document is a finished edit, so check it now.
    if (wholeDocumentChange.get(change.document.uri)) {
        checkDocument(change.document);
        return;
    }
    // VSCode sends a firehose of change events. Only check after it's been quiet for 1 second.
    const timer = timers.get(change.document.uri);
    if (timer) clearTimeout(timer);
    const newTimer = setTimeout(function () {
        checkDocument(change.document);
    }, 1000);
    timers.set(change.document.uri, newTimer);
});

// Checks a document once for each version.  A client that edits a file whole
// sends a change and then a save of the same version, and each check is a perl
// -c and a perlcritic that would otherwise compete for the CPU.  A check of an
// older version that is still running is stopped, since nothing it found would
// be published.  force checks a version again, as after a change of settings.
function checkDocument(textDocument: TextDocument, force = false): Promise<void> {
    const uri = textDocument.uri;
    const timer = timers.get(uri);
    if (timer) clearTimeout(timer);
    timers.delete(uri);

    if (!force && checkedVersions.get(uri) === textDocument.version) return Promise.resolve();
    checkedVersions.set(uri, textDocument.version);

    runningChecks.get(uri)?.abort();
    const controller = new AbortController();
    runningChecks.set(uri, controller);
    return validatePerlDocument(textDocument, controller.signal).finally(() => {
        if (runningChecks.get(uri) === controller) runningChecks.delete(uri);
    });
}

async function validatePerlDocument(textDocument: TextDocument, signal: AbortSignal): Promise<void> {
    const fileName = basename(Uri.parse(textDocument.uri).fsPath);

    const settings = await getDocumentSettings(textDocument.uri);
    nLog("Found settings", settings);

    const progressToken = navSymbols.has(textDocument.uri) ? null : await startProgress(connection, `Initializing ${fileName}`, settings);

    const start = Date.now();

    const workspaceFolders = await getWorkspaceFoldersSafe();

    const uri = textDocument.uri;

    // Sends the newest diagnostics of each kind.  Until a kind arrives from
    // this check, the last ones of that kind stand in, so that the file does
    // not "blink" between the compilation and critic results.
    const publish = () => {
        const compDiags = documentCompDiags.get(uri) ?? [];
        sendDiags({ uri, diagnostics: compDiags.concat(documentDiags.get(uri) ?? []) });
    };

    // The critic diagnostics so far of this check, and the policies that made them.
    const freshCritic: Diagnostic[] = [];
    const policiesRun: Set<string> = new Set();
    const onCriticTier = (diagnostics: Diagnostic[], policies: string[]) => {
        if (signal.aborted) return;
        freshCritic.push(...diagnostics);
        policies.forEach((policy) => policiesRun.add(policy));
        // Older diagnostics of a policy that has not run yet still stand in for it.
        const older = (documentDiags.get(uri) ?? []).filter((diag) => !policiesRun.has(String(diag.code)));
        documentDiags.set(uri, freshCritic.concat(older));
        nLog("Perl Critic first tier: " + (Date.now() - start) / 1000 + " seconds", settings);
        publish();
    };

    try {
        const pCompile = perlcompile(textDocument, workspaceFolders, settings, signal); // Start compilation
        const pCritic = perlcritic(textDocument, workspaceFolders, settings, onCriticTier, signal); // Start perlcritic
        const pImports = perlimports(textDocument, workspaceFolders, settings); // Start perlimports

        let perlOut = await pCompile;
        if (signal.aborted) return;
        nLog("Compilation Time: " + (Date.now() - start) / 1000 + " seconds", settings);
        if (!perlOut) {
            documentCompDiags.delete(uri);
            return;
        }
        documentCompDiags.set(uri, perlOut.diags);
        publish();

        navSymbols.set(uri, perlOut.perlDoc);

        // Perl critic things
        const diagCritic = await pCritic;
        const diagImports = await pImports;
        if (signal.aborted || !diagCritic) return;
        let newDiags: Diagnostic[] = [];

        if (settings.perlcriticEnabled) {
            newDiags = newDiags.concat(diagCritic);
            nLog("Perl Critic Time: " + (Date.now() - start) / 1000 + " seconds", settings);
        }

        if (settings.perlimportsLintEnabled) {
            newDiags = newDiags.concat(diagImports);
            nLog(`perlimports Time: ${(Date.now() - start) / 1000} seconds`, settings);
        }

        documentDiags.set(uri, newDiags); // May need to clear out old ones if a user changed their settings.
        publish();
    } finally {
        endProgress(connection, progressToken);
    }
}

function sendDiags(params: PublishDiagnosticsParams): void {
    // Before sending new diagnostics, check if the file is still open.
    if (documents.get(params.uri)) {
        connection.sendDiagnostics(params);
    } else {
        connection.sendDiagnostics({ uri: params.uri, diagnostics: [] });
    }
}

connection.onDidChangeConfiguration(async (change) => {
    if (hasConfigurationCapability) {
        // Reset all cached document settings
        documentSettings.clear();
    } else {
        globalSettings = { ...defaultSettings, ...change?.settings?.perlnavigator };
    }

    if (change?.settings?.perlnavigator) {
        // Despite what it looks like, this fires on all settings changes, not just Navigator
        await rebuildModCache();
        stopCriticWorkers(); // A worker keeps the settings that it started with
        for (const doc of documents.all()) {
            // sequential changes
            await checkDocument(doc, true);
        }
    }
});

// This handler provides the initial list of the completion items.
connection.onCompletion((params: TextDocumentPositionParams): CompletionList | undefined => {
    let document = documents.get(params.textDocument.uri);
    let perlDoc = navSymbols.get(params.textDocument.uri);
    let mods = availableMods.get("default");

    if (!document) return;
    if (!perlDoc) return; // navSymbols is an LRU cache, so the navigation elements will be missing if you open lots of files
    if (!mods) mods = new Map();
    const completions: CompletionItem[] = getCompletions(params, perlDoc, document, mods);
    return {
        items: completions,
        isIncomplete: false,
    };
});

connection.onCompletionResolve(async (item: CompletionItem): Promise<CompletionItem> => {

    const perlElem: PerlElem = item.data.perlElem;

    let perlDoc = navSymbols.get(item.data?.docUri);
    if (!perlDoc) return item;

    let mods = availableMods.get("default");
    if (!mods) mods = new Map();

    const docs = await getCompletionDoc(perlElem, perlDoc, mods);
    if (docs?.match(/\w/)) {
        item.documentation = { kind: "markdown", value: docs };;
    }
    return item;
});


connection.onHover(async (params) => {
    let document = documents.get(params.textDocument.uri);
    let perlDoc = navSymbols.get(params.textDocument.uri);
    let mods = availableMods.get("default");
    if (!mods) mods = new Map();

    if (!document || !perlDoc) return;

    return await getHover(params, perlDoc, document, mods);
});

connection.onDefinition(async (params) => {
    let document = documents.get(params.textDocument.uri);
    let perlDoc = navSymbols.get(params.textDocument.uri);
    let mods = availableMods.get("default");
    if (!mods) mods = new Map();
    if (!document) return;
    // Parse on-demand if navSymbols hasn't been populated yet (race condition with validatePerlDocument)
    if (!perlDoc) {
        perlDoc = await parseDocument(document, ParseType.selfNavigation);
    }
    let locOut: Location | Location[] | undefined = await getDefinition(params, perlDoc, document, mods);
    return locOut;
});

connection.onDocumentSymbol(async (params) => {
    let document = documents.get(params.textDocument.uri);
    // We might  need to async wait for the document to be processed, but I suspect the order is fine
    if (!document) return;
    return getSymbols(document, params.textDocument.uri);
});

connection.onWorkspaceSymbol((params) => {
    let defaultMods = availableMods.get("default");
    if (!defaultMods) return;
    return getWorkspaceSymbols(params, defaultMods);
});

connection.onDocumentFormatting(async (params) => {
    let document = documents.get(params.textDocument.uri);
    const settings = await getDocumentSettings(params.textDocument.uri);
    const workspaceFolders = await getWorkspaceFoldersSafe();

    if (!document || !settings) return;
    const editOut: TextEdit[] | undefined = await formatDoc(params, document, settings, workspaceFolders, connection);
    return editOut;
});

connection.onDocumentRangeFormatting(async (params) => {
    let document = documents.get(params.textDocument.uri);
    const settings = await getDocumentSettings(params.textDocument.uri);
    const workspaceFolders = await getWorkspaceFoldersSafe();

    if (!document || !settings) return;
    const editOut: TextEdit[] | undefined = await formatRange(params, document, settings, workspaceFolders, connection);
    return editOut;
});

connection.onSignatureHelp(async (params) => {
    let document = documents.get(params.textDocument.uri);
    let perlDoc = navSymbols.get(params.textDocument.uri);
    let mods = availableMods.get("default");
    if (!mods) mods = new Map();
    if (!document || !perlDoc) return;
    const signature = await getSignature(params, perlDoc, document, mods);
    return signature;
});

connection.onShutdown((handler) => {
    stopCriticWorkers();
    try {
        cleanupTemporaryAssetPath();
    } catch (error) {}
});

process.on("unhandledRejection", function (reason, p) {
    console.error("Caught an unhandled Rejection at: Promise ", p, " reason: ", reason);
});

// Make the text document manager listen on the connection
// for open, change and close text document events
documents.listen(connection);

// Listen on the connection
connection.listen();
