use strict;
use warnings;
use File::Path qw( mkpath );
use File::Spec;
use File::Temp qw( tempdir );
use FindBin qw( $Bin );
use IPC::Open3 qw( open3 );
use Symbol qw( gensym );
use Test::More import => [qw( diag done_testing is isnt like plan subtest unlike )];

# criticWrapper.pl --fast runs Perl::Critic through App::fperlcritic when it loads, and plain
# Perl::Critic when it does not. Either way the violations must be those of plain Perl::Critic.
# Runs the wrapper in a subprocess, like the server does.

plan skip_all => 'Perl::Critic is not installed' if !eval { require PPI; require Perl::Critic; 1 };

my $wrapper = File::Spec->rel2abs("$Bin/../server/src/perl/criticWrapper.pl");
my $profile = File::Spec->rel2abs("$Bin/../server/src/perl/defaultCriticProfile");
my $dir     = tempdir( CLEANUP => 1 );

# Violations at every severity, so that a policy that the fast check skips or repeats shows.
my $source = <<'PL';
package Foo;
sub bar { my $x = shift; print STDOUT $x if $x == 1; return; }
sub baz { eval "1"; open FH, "/bogus"; return @_ }
1;
PL

# An App::fperlcritic that does not load, as when it is not installed.
write_file( "$dir/missing/App/fperlcritic.pm", "die qq{App::fperlcritic is not installed\\n};\n" );

# An App::fperlcritic that loads, and whose Worker dies in the check.
write_file( "$dir/broken/App/fperlcritic.pm", "package App::fperlcritic;\nour \$VERSION = q{0.005};\nsub install { 1 }\n1;\n" );
write_file( "$dir/broken/App/fperlcritic/Worker.pm", <<'PM' );
package App::fperlcritic::Worker;
sub new { return bless {}, shift }
sub critique { die "The workers failed\n" }
1;
PM

# An App::fperlcritic older than 0.005, whose Worker finds nothing, so that a check that uses it shows.
write_file( "$dir/old/App/fperlcritic.pm", "package App::fperlcritic;\nour \$VERSION = q{0.004};\nsub install { 1 }\n1;\n" );
write_file( "$dir/old/App/fperlcritic/Worker.pm", <<'PM' );
package App::fperlcritic::Worker;
sub new { return bless {}, shift }
sub critique { return }
1;
PM

my $plain = critic();
my $plain_violations = violations($plain);
isnt( $plain_violations, '', 'plain Perl::Critic finds violations in the source' );
unlike( $plain, qr/App::fperlcritic/, 'without --fast, the wrapper does not use App::fperlcritic' );

subtest 'App::fperlcritic is not installed' => sub {
    my $out = critic( "-I$dir/missing", '--fast' );
    unlike( $out, qr/with App::fperlcritic/, 'the log does not claim App::fperlcritic' );
    is( violations($out), $plain_violations, 'the violations are those of plain Perl::Critic' );
};

subtest 'App::fperlcritic is older than 0.005' => sub {
    my $out = critic( "-I$dir/old", '--fast' );
    unlike( $out, qr/with App::fperlcritic/, 'the log does not claim App::fperlcritic' );
    is( violations($out), $plain_violations, 'the violations are those of plain Perl::Critic' );
};

subtest 'the Worker of App::fperlcritic dies' => sub {
    my $out = critic( "-I$dir/broken", '--fast' );
    like( $out, qr/App::fperlcritic failed, so plain Perl::Critic checks the file: The workers failed/, 'the log says why' );
    is( violations($out), $plain_violations, 'the violations are those of plain Perl::Critic' );
};

subtest 'App::fperlcritic is installed' => sub {
    plan skip_all => 'App::fperlcritic 0.005 or later is not installed' if !eval { require App::fperlcritic; App::fperlcritic->VERSION('0.005'); require App::fperlcritic::Worker; 1 };
    my $out = critic('--fast');
    like( $out, qr/using profile \S+ with App::fperlcritic/, 'the log says that App::fperlcritic checks the file' );
    unlike( $out, qr/App::fperlcritic failed/, 'App::fperlcritic does not fall back' );
    is( violations($out), $plain_violations, 'the violations are those of plain Perl::Critic' );
};

done_testing;

# The output of the wrapper for the source, with the perl options and wrapper options given.
sub critic {
    my @perl_opts = grep { /^-I/ } @_;
    my @opts      = grep { !/^-I/ } @_;
    my $pid = open3( my $in, my $out, my $err = gensym, $^X, @perl_opts, $wrapper,
        '--file', "$dir/Foo.pm", '--profile', $profile, '--severity', 1, @opts );
    print {$in} $source;
    close $in;
    my $output = do { local $/; <$out> };
    my $errors = do { local $/; <$err> };
    waitpid $pid, 0;
    is( $?, 0, "the wrapper exits 0 with @_" ) or diag($errors);
    return $output;
}

# The violations in the output of the wrapper, sorted, because parallel policies report in any order.
sub violations {
    my ($output) = @_;
    return join "\n", sort grep { length } split /~\|\|~\n?/, ( split /^Perl Critic violations:\n/m, $output, 2 )[1] // '';
}

sub write_file {
    my ( $path, $content ) = @_;
    my ( undef, $parent ) = File::Spec->splitpath($path);
    mkpath($parent);
    open( my $fh, '>', $path ) or die "Can't write $path: $!";
    print {$fh} $content;
    close $fh;
}
