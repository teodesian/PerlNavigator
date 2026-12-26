use strict;
use warnings;
use Getopt::Long qw( GetOptions );
use Cwd();
use File::Spec ();
use File::Basename ();
use utf8;
use Unicode::Normalize qw( NFKD );
use Encode ();
use IO::Select ();
use JSON::PP ();
use POSIX ();
use Time::HiRes ();
use open qw(:std :utf8);

my ($file, $profile, $severity, $theme, $exclude, $include, $worker);

# A test loads this file with require, to call its subs without running it.
exit(main()) if !caller;

sub main {
    GetOptions ("file=s"     => \$file,
                "profile=s"  => \$profile,
                "severity=s" => \$severity,
                "theme=s"    => \$theme,
                "exclude=s"  => \$exclude,
                "include=s"  => \$include,
                "worker"     => \$worker,
                );

    return run_worker() if $worker;

    my $sSource = do { local $/; <STDIN> };

    if ( !eval{ require PPI; require Perl::Critic; 1} ){
        print "\nSkipping Perl::Critic as it is not installed\n";
        # Quit early is fine, but needs to happen after fully reading STDIN due to a pipe issue on MacOS.
        return 0;
    }

    die("Did not pass any source via stdin") if !defined($sSource);

    $profile = resolve_profile($profile);

    # Do not check for readability of the source $file since we never actually read it. Only checking the name for policy violations.
    print "Perlcritic on $file and using profile $profile \n";

    # The policies, and so Perl::Critic::Distribution, load before the
    # document is prepared, so that the document can be shared with it.
    my $critic = build_critic();
    my $doc = prepare_document($sSource, $file);

    my @violations = $critic->critique($doc);

    print "Perl Critic violations:\n";
    foreach my $viol (@violations){
        print "$viol\n";
    }
    return 0;
}

sub build_critic {
    my $exclude_ref = $exclude ? [$exclude] : [] ;
    my $include_ref = $include ? [$include] : [] ;

    my $critic = Perl::Critic->new( -profile => $profile, -severity => $severity, -theme => $theme, -exclude => $exclude_ref, -include => $include_ref);
    my $message_format = $ENV{'PERL_NAVIGATOR_CRITIC_MESSAGE_FORMAT'} // '%m';
    Perl::Critic::Violation::set_format("~|~%s~|~%l~|~%c~|~${message_format}~|~%p~||~");
    return $critic;
}

sub prepare_document {
    my ($source, $filename) = @_;

    $source =~ s/([^\x00-\x7F])/AsciiReplacementChar($1)/ge;
    $source = adjustForKeywords($source);

    my $ppi = PPI::Document->new( \$source );
    $ppi->{filename} = $filename;
    share_document( $filename, $ppi );
    return $ppi;
}

# Perl::Critic::Distribution reads every file of a distribution for the
# policies that need all of it.  Tell it that this file holds the document
# that Perl::Critic checks, which is the text of the editor, not the file on
# disk.  Then it does not parse the file again, and does not write its cache
# for text that may be unsaved.  It is loaded only when a policy uses it, and
# a version without use_document reads the file from disk.
sub share_document {
    my ( $filename, $ppi ) = @_;

    return if !defined $filename || !$ppi || !Perl::Critic::Distribution->can('use_document');
    return if eval { Perl::Critic::Distribution->use_document( $filename, $ppi ); 1 };
    print STDERR "Perl::Critic::Distribution reads $filename from disk: $@";
    return;
}

# The worker: one process that loads Perl::Critic and every policy once, for
# many checks.  It reads requests from STDIN and writes replies to STDOUT.
#
# A request is one line of JSON, {"type":"critique","id":N,"file":F,"bytes":B,
# "budget_ms":M}, followed by B bytes of UTF-8 source.  {"type":"cancel","id":N}
# stops request N at the next policy.  Each reply is one line of ASCII JSON:
# {"type":"ready"} or {"type":"fatal"} once at the start, then for each request
# one or two {"type":"tier"} replies, the last with "final":true, or one
# {"type":"error"} or {"type":"cancelled"}.
#
# Each check runs in a child forked for it, and this process never runs a
# policy.  A policy may keep what it learned for the life of its process:
# ProhibitUnusedDefinitions and ProhibitMisplacedMethods keep an index of every
# sub of a distribution, by its root, and never build it again.  Kept from one
# check to the next, that would miss an edit to another file.  A child starts
# from the state of a process that has just loaded the policies, as a new
# perlcritic would, and its state goes away with it.  The document that a
# child gives to Perl::Critic::Distribution goes away with it too.
sub run_worker {
    # The replies get a descriptor of their own.  A policy that prints, or a
    # program that a policy runs, would otherwise write into the middle of a
    # reply.  What they print goes to STDERR instead.
    open( my $replies,  '>&', \*STDOUT ) or die "Cannot dup STDOUT: $!";
    open( my $requests, '<&', \*STDIN )  or die "Cannot dup STDIN: $!";
    open( STDOUT, '>&', \*STDERR ) or die "Cannot send STDOUT to STDERR: $!";
    open( STDIN, '<', File::Spec->devnull() ) or die "Cannot read STDIN from the null device: $!";
    binmode $replies;
    binmode $requests;
    $replies->autoflush(1);

    my $json = JSON::PP->new->ascii->canonical;
    my $send = sub { print {$replies} $json->encode( $_[0] ), "\n"; };

    # Perl on Windows emulates fork with threads, and IO::Select cannot wait
    # on a pipe there.  The server then starts perl for each check, as before.
    if ( $^O eq 'MSWin32' ) {
        $send->( { type => 'fatal', message => 'The Perl::Critic worker needs fork' } );
        return 0;
    }

    if ( !eval { require PPI; require Perl::Critic; 1 } ) {
        $send->( { type => 'fatal', message => 'Skipping Perl::Critic as it is not installed' } );
        return 0;
    }

    my $critic = eval {
        $profile = resolve_profile($profile);
        build_critic();
    };
    if ( !$critic ) {
        $send->( { type => 'fatal', message => "$@" } );
        return 1;
    }
    $send->( { type => 'ready', profile => $profile } );

    my $reader = frame_reader($requests);

    # What each policy cost on the last check that ran it, in seconds for each
    # byte of source, by the class of the policy.
    my $cost = {};

    while ( my $request = $reader->{next}->(1) ) {

        # A cancel for a request that already finished.
        next if ( $request->{type} // '' ) ne 'critique';

        my $measured = eval { run_check( $critic, $request, $cost, $send, $reader, $json ) };
        if ( !$measured ) {
            $send->( { type => 'error', id => $request->{id}, message => "$@" } );
            next;
        }
        $cost = $measured;
    }
    return 0;
}

# Runs one request in a child, and waits for it while it reads any cancel for
# it.  Returns what the policies cost, with what the child measured.
sub run_check {
    my ( $critic, $request, $cost, $send, $reader, $json ) = @_;

    my $id = $request->{id};
    pipe( my $from_child, my $to_parent ) or die "Cannot make a pipe: $!";
    binmode $from_child;
    binmode $to_parent;

    # Set before the fork, so that a cancel which arrives at once finds the
    # handler already in the child.
    my $stop = 0;
    local $SIG{TERM} = sub { $stop = 1 };
    my $pid = fork() // die "Cannot fork: $!";

    if ( !$pid ) {
        close $from_child;
        my $status = eval { critique_request( $critic, $request, $cost, $send, sub { $stop } ) };
        if ( !$status ) {
            $send->( { type => 'error', id => $id, message => "$@" } );
            $status = 'error';
        }
        print {$to_parent} $json->encode( { status => $status, cost => $cost } );
        close $to_parent;

        # Not exit: the END blocks and destructors of this process belong to
        # the worker, which goes on.
        POSIX::_exit(0);
    }
    close $to_parent;

    my $result    = '';
    my $cancelled = 0;
    my $wait      = IO::Select->new($from_child);
    $wait->add( $reader->{fh} ) if !$reader->{at_end}->();
    while (1) {
        while ( my $frame = $reader->{read}->(0) ) {
            my $type = $frame->{type} // '';
            if ( $type eq 'cancel' && ( $frame->{id} // '' ) eq $id ) {
                kill 'TERM', $pid;
                $cancelled = 1;
            }
            elsif ( $type eq 'cancel' ) {
                # The server sends the next request once the last tier of this
                # one arrives, which is before this child exits.
                my $queued = @{ $reader->{queue} };
                @{ $reader->{queue} } = grep { ( $_->{id} // '' ) ne ( $frame->{id} // '' ) } @{ $reader->{queue} };
                $send->( { type => 'cancelled', id => $frame->{id} } ) if @{ $reader->{queue} } < $queued;
            }
            elsif ( $type eq 'critique' ) {
                push @{ $reader->{queue} }, $frame;
            }
        }
        if ( $reader->{at_end}->() && $wait->exists( $reader->{fh} ) ) {
            # The server is gone, so nobody wants the answer.
            $wait->remove( $reader->{fh} );
            kill 'TERM', $pid;
        }
        next if !grep { $_ == $from_child } $wait->can_read();
        my $read = sysread( $from_child, $result, 1 << 16, length $result );
        last if !$read;
    }
    close $from_child;
    waitpid( $pid, 0 );

    my $outcome = eval { $json->decode($result) };
    return $outcome->{cost} if ref $outcome eq 'HASH';
    if ($cancelled) {
        $send->( { type => 'cancelled', id => $id } );
        return $cost;
    }
    die "The check stopped with wait status $?\n";
}

# Reads the frames of the protocol from a handle.  read->(1) waits for a frame
# and returns undef at the end of input.  read->(0) returns undef at once when
# no whole frame has arrived yet.  queue holds frames that were read early, and
# next hands those out before it reads.  at_end says whether the input ended.
sub frame_reader {
    my ($fh) = @_;

    my $buffer = '';
    my $eof    = 0;
    my $json   = JSON::PP->new;
    my $select = IO::Select->new($fh);

    my $reader = { fh => $fh, queue => [], at_end => sub { $eof } };
    $reader->{next} = sub {
        my ($block) = @_;
        return shift @{ $reader->{queue} } if @{ $reader->{queue} };
        return $reader->{read}->($block);
    };
    $reader->{read} = sub {
        my ($block) = @_;
        while (1) {
            my $newline = index( $buffer, "\n" );
            if ( $newline >= 0 ) {
                my $header = $json->decode( substr( $buffer, 0, $newline ) );
                my $bytes  = $header->{bytes} // 0;
                if ( length($buffer) >= $newline + 1 + $bytes ) {
                    substr( $buffer, 0, $newline + 1, '' );
                    $header->{source} = substr( $buffer, 0, $bytes, '' );
                    return $header;
                }
            }
            return if $eof;
            return if !$block && !$select->can_read(0);
            my $read = sysread( $fh, $buffer, 1 << 16, length $buffer );
            die "Cannot read a request: $!" if !defined $read;
            $eof = 1 if !$read;
        }
    };
    return $reader;
}

# Runs the policies on the source of a request, and sends the violations of
# each tier as it finishes.  Records in $cost what each policy took.  Returns
# "done", or "cancelled" when $cancelled returned true before a policy or
# before a tier is sent.
sub critique_request {
    my ( $critic, $request, $cost, $send, $cancelled ) = @_;

    my $id     = $request->{id};
    my $bytes  = length( $request->{source} ) || 1;
    my $source = Encode::decode( 'UTF-8', $request->{source} );

    my $config = $critic->config();
    my $doc    = Perl::Critic::Document->new(
        -source               => prepare_document( $source, $request->{file} ),
        '-program-extensions' => [ $config->program_extensions_as_regexes() ],
    );
    my @policies = $critic->policies();

    # Each tier needs Perl::Critic::_critique, which runs one policy on a
    # document; Perl::Critic has no public call that does.  Without it, or
    # with top, which ranks the violations of every policy together, the
    # check is one tier.
    if ( !Perl::Critic->can('_critique') || $config->top() || !$request->{budget_ms} ) {
        my @violations = $critic->critique($doc);
        $send->( { type => 'tier', id => $id, final => JSON::PP::true(), policies => [ map { short_name($_) } @policies ], output => join( '', map { "$_\n" } @violations ) } );
        return 'done';
    }

    # What Perl::Critic::critique does before it runs the policies.
    $doc->process_annotations() if !$config->force();

    my @tiers = split_tiers( \@policies, $cost, $bytes, $request->{budget_ms} / 1000 );
    foreach my $n ( 0 .. $#tiers ) {
        my @violations;
        foreach my $policy ( @{ $tiers[$n] } ) {
            if ( $cancelled->() ) {
                $send->( { type => 'cancelled', id => $id } );
                return 'cancelled';
            }
            my $start = Time::HiRes::time();
            push @violations, Perl::Critic::_critique( $policy, $doc );
            $cost->{ ref $policy } = ( Time::HiRes::time() - $start ) / $bytes;
        }
        # A cancel that arrives during the last policy of a tier.
        if ( $cancelled->() ) {
            $send->( { type => 'cancelled', id => $id } );
            return 'cancelled';
        }
        @violations = Perl::Critic::Violation->sort_by_location(@violations);
        $send->(
            {
                type     => 'tier',
                id       => $id,
                final    => $n == $#tiers ? JSON::PP::true() : JSON::PP::false(),
                policies => [ map { short_name($_) } @{ $tiers[$n] } ],
                output   => join( '', map { "$_\n" } @violations ),
            }
        );
    }
    return 'done';
}

# Splits the policies into the ones to report first and the rest.  The first
# tier is the cheapest policies, by what each cost for each byte on its last
# check, that together are estimated to fit in the budget for this many bytes.
# With a policy that has not run yet, there is nothing to estimate from, and
# every policy is in one tier.  Each tier keeps the order of Perl::Critic.
sub split_tiers {
    my ( $policies, $cost, $bytes, $budget ) = @_;

    # ProhibitUselessNoCritic reports a "## no critic" that suppressed nothing,
    # so it has to run after every other policy has had its chance to be
    # suppressed.  Perl::Critic runs it last for the same reason.
    my $useless = 'Perl::Critic::Policy::Miscellanea::ProhibitUselessNoCritic';
    my @last    = grep { ref $_ eq $useless } @$policies;
    my @others  = grep { ref $_ ne $useless } @$policies;

    return ( [ @others, @last ] ) if grep { !defined $cost->{ ref $_ } } @others;

    my %first;
    my $spent = 0;
    foreach my $policy ( sort { $cost->{ ref $a } <=> $cost->{ ref $b } || ref $a cmp ref $b } @others ) {
        my $estimate = $cost->{ ref $policy } * $bytes;
        last if $spent + $estimate > $budget;
        $spent += $estimate;
        $first{ ref $policy } = 1;
    }

    # A second tier of ProhibitUselessNoCritic alone would be an update with
    # nothing new in it.
    my @first = grep { $first{ ref $_ } } @others;
    my @rest  = grep { !$first{ ref $_ } } @others;
    return ( \@first, [ @rest, @last ] ) if @first && @rest;
    return ( [ @others, @last ] );
}

# The name of a policy as %p of a violation gives it.
sub short_name {
    my ($policy) = @_;
    ( my $name = ref $policy ) =~ s/\APerl::Critic::Policy:://;
    return $name;
}

sub adjustForKeywords {
    # PPI can't handle Keywords like `async` or `method`. This is a couple of hacks to make it work.
    # Be careful about using \s in any substitutions since it'll match newlines and throw off the line count for reporting issues.

    my $sSource = shift;

    # Change `async sub` to `sub`, and keep the word sub aligned where the line started. Also supports method and multi
    $sSource =~ s/^(\h*)(?:async\h+)?(?:multi\h+)?(?:method|sub)\h(?=\h*\w)/${1}sub /gm;

    # Another possible alignment. This was an attempt at keeping the name aligned.
    # $sSource =~ s/^(\h*)((?:async\h+)?)(method|sub)\h(?=\h*\w)/"$1" . (" " x (length($2) + length($3) - 3)) . "sub "/gme;

    if ($sSource =~ /^use\h+(?:Object::Pad|feature\h.*class.*|experimental\h.*class.*|Feature::Compat::Class)[\h;]/m){
        # Object::Pad or the new corinna. Eventually needs to be updated with use v.?? when it becomes part of a feature bundle

        # Remove :isa statements since they trip Subroutines::ProhibitCallsToUndeclaredSubs. This regex is less robust (e.g. version declaration), so we'll remove "class" in a seperate one.
        $sSource =~ s/^(\h*class\h+[\w:]+\h+):\h*isa\(\h*[\w:]+\h*\)/$1/gm;

        # classes become packages (which they are) to support RequireExplicitPackage and RequireFilenameMatchesPackage
        $sSource =~ s/^(\h*)class\h(?=\h*\w)/${1}package /gm;

        # Should these be mangled? Subroutines::ProhibitBuiltinHomonyms triggers on these
        # ADJUST blocks and similar are not processed correctly since they aren't recognized. Important for Modules::RequireEndWithOne
        $sSource =~ s/^(\h*)(ADJUST|ADJUST\h+:params|ADJUSTPARAMS|BUILD)(?=\h*\s?(\{|\())/${1}sub $2/gm;

        # Change private sigil'd methods to regular subs. Single underscore would get caught by Subroutines::ProhibitUnusedPrivateSubroutines
        $sSource =~ s/^(\h*)method\h+\$(?=\w)/${1}sub /gm;

        # Remove param(name) from source, since they get confused for subs as well.
        $sSource =~ s/^(\h*field\h+[\$\@\%]\w+\s+):param\(\s*\w+\s*\)/${1}/gm;
    }

    return $sSource;
}

sub AsciiReplacementChar {
    # Tries to find ascii replacements for non-ascii characters.
    # Usually a horrible solution, but Perl::Critic otherwise crashes on unicode data

    my ( $sChar ) = @_;
    my $sSanitized= NFKD($sChar);
    $sSanitized =~ s/[^a-zA-Z]//g;
    if(length($sSanitized) >= 1){
        # This path is decent. Basically strips accents and character modifiers.
        # Might turn 1 character into multiple (ligatures, roman numerals)
        return $sSanitized
    }
    # Far worse, but we still need a character. Map to a deterministic choice in A-Za-z.
    # Totally butchers the word, but allows critic to still find unused subs, duplicate hash keys, etc.
    my $ord = ord($sChar) % 52;
    return $ord < 26 ? chr($ord + 65) : chr($ord + 71);
}

# Search for critic policy.
# Follow the same convention as the upstream tool: https://metacpan.org/pod/Perl::Critic#CONFIGURATION
# Opts > Env > cwd > home > default
# You may be asking yourself, why do any of this at all versus the simplicity of the tidy wrapper?
# Perltidy follows the same logic to resolve RC files, after all.
# Because we want to provide a default configuration file, which means we have to substantially reimplement logic in Perl::Critic::UserProfile.
# This is because the default behavior of Perl::Critic is to load all available policies installed, which leads to inconsistent behavior.
sub resolve_profile {
    my $profile = shift;

    # As perlcritic --profile does, Perl::Critic::UserProfile dies on one it cannot read.
    return $profile if defined $profile && length $profile;

    my @possible_rc = (
        $ENV{'PERLCRITIC'},
        File::Spec->catfile( Cwd::getcwd(), '.perlcriticrc' ),
        File::Spec->catfile( find_home_dir(), '.perlcriticrc' ),
        File::Spec->catfile( File::Basename::dirname(__FILE__), 'defaultCriticProfile' ),
    );

    foreach my $rc (@possible_rc) {
        # It is not necessary and indeed would be a TOCTOU to die because of a file test here.
        # Perl::Critic::UserProfile will die if it cant't parse via Config::Tiny.
        return $rc if $rc && -f $rc;
    }

    # If nothing above exists, go with the default behavior.
    return;
}

sub find_home_dir {
    # This logic is taken from File::HomeDir::Tiny (via Perl::Critic)
    return
        ($^O eq 'MSWin32') && ("$]" < 5.016)  ## no critic ( Variables::ProhibitPunctuationVars ValuesAndExpressions::ProhibitMagicNumbers ValuesAndExpressions::ProhibitMismatchedOperators )
            ? ($ENV{HOME} || $ENV{USERPROFILE})
            : (<~>)[0];
}

1;
