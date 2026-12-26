use strict;
use warnings;
use Test::More;
use FindBin ();
use File::Spec ();
use File::Temp ();
use IPC::Open2 qw( open2 );
use JSON::PP ();

my $wrapper = File::Spec->catfile( $FindBin::Bin, '..', 'src', 'perl', 'criticWrapper.pl' );
my $test_lib = File::Spec->catdir( $FindBin::Bin, 'lib' );

require_ok($wrapper);

# Stand-ins for policy objects: split_tiers only looks at their class.
sub policies { return map { bless {}, "Fake::Policy::$_" } @_ }
sub names    { return [ map { ref( $_ ) =~ s/\AFake::Policy:://r } @{ $_[0] } ] }
my $useless = 'Perl::Critic::Policy::Miscellanea::ProhibitUselessNoCritic';

subtest split_tiers => sub {
    my @policies = ( policies(qw{ Cheap Dear Middling }), bless( {}, $useless ) );
    my %cost     = ( 'Fake::Policy::Cheap' => 1, 'Fake::Policy::Dear' => 100, 'Fake::Policy::Middling' => 10, $useless => 0 );

    # A check runs the tiers, and the policies in each, in the order returned.
    my @tiers = main::split_tiers( \@policies, {}, 1, 1000 );
    is( scalar @tiers, 1, 'With a policy that never ran, there is one tier' );
    is( ref $tiers[0][-1], $useless, 'ProhibitUselessNoCritic runs last, after every policy it judges' );

    @tiers = main::split_tiers( \@policies, \%cost, 1, 11 );
    is( scalar @tiers, 2, 'Policies that cost more than the budget go to a second tier' );
    is_deeply( names( $tiers[0] ), [qw{ Cheap Middling }], 'The first tier keeps the order of Perl::Critic' );
    is_deeply( [ map { ref } @{ $tiers[1] } ], [ 'Fake::Policy::Dear', $useless ], 'ProhibitUselessNoCritic stays in the last tier, even though it costs nothing' );

    @tiers = main::split_tiers( \@policies, \%cost, 1, 10.999 );
    is_deeply( names( $tiers[0] ), [qw{ Cheap }], 'An estimate just over the budget does not fit' );

    @tiers = main::split_tiers( \@policies, \%cost, 2, 22 );
    is_deeply( names( $tiers[0] ), [qw{ Cheap Middling }], 'The estimate scales with the size of the source' );

    @tiers = main::split_tiers( \@policies, \%cost, 1, 111 );
    is( scalar @tiers, 1, 'When every policy fits, there is one tier' );

    @tiers = main::split_tiers( \@policies, \%cost, 1, 0.5 );
    is( scalar @tiers, 1, 'When no policy fits, there is one tier' );
};

subtest share_document => sub {
    plan skip_all => 'Perl::Critic::Distribution has no use_document' if !eval { require Perl::Critic::Distribution; Perl::Critic::Distribution->can('use_document') };
    require PPI;
    local %Perl::Critic::Distribution::DOCUMENT;

    my $dir  = File::Temp->newdir();
    my $file = File::Spec->catfile( $dir, 'Thing.pm' );
    my $ppi  = PPI::Document->new( \"package Thing;\n1;\n" );
    main::share_document( $file, $ppi );
    my ($held) = values %Perl::Critic::Distribution::DOCUMENT;
    is( $held && $held->{ppi}, $ppi, 'The document that Perl::Critic checks is the one Perl::Critic::Distribution reads for the file' );

    main::share_document( undef, $ppi );
    is( scalar keys %Perl::Critic::Distribution::DOCUMENT, 1, 'Source with no file name is not shared' );
};

subtest frame_reader => sub {
    pipe( my $from, my $to ) or die "pipe: $!";
    binmode $_ for $from, $to;
    $to->autoflush(1);
    my $reader = main::frame_reader($from);

    print {$to} qq({"type":"critique","id":1,"bytes":5}\nab);
    is( $reader->{read}->(0), undef, 'A request whose source has not all arrived is not handed out' );
    print {$to} qq(cde{"type":"cancel","id":1}\n);
    my $frame = $reader->{read}->(0);
    is( $frame->{source}, 'abcde', 'The source is the number of bytes the header gives' );
    is( $reader->{read}->(0)->{type}, 'cancel', 'The frame after it is read from the same buffer' );
    close $to;
    is( $reader->{read}->(1), undef, 'The end of input ends the frames' );
    ok( $reader->{at_end}->(), 'The reader says that the input ended' );
};

subtest worker => sub {
    plan skip_all => 'Perl::Critic is not installed' if !eval { require Perl::Critic; 1 };

    my $dir     = File::Temp->newdir();
    my $profile = File::Spec->catfile( $dir, 'perlcriticrc' );
    open( my $fh, '>', $profile ) or die "$profile: $!";
    print {$fh} "only = 1\nseverity = 1\n[NavigatorTest::CountsChecks]\n[NavigatorTest::Slow]\n";
    close $fh;

    my $pid = open2( my $out, my $in, $^X, '-I', $test_lib, $wrapper, '--worker', '--profile', $profile );
    binmode $_ for $out, $in;
    $in->autoflush(1);
    my $json  = JSON::PP->new->canonical;
    my $reply = sub { my $line = <$out>; return defined $line ? $json->decode($line) : undef };
    my $send  = sub {
        my ( $id, $source, %more ) = @_;
        print {$in} $json->encode( { type => 'critique', id => $id, file => '/bogus/Thing.pm', bytes => length $source, %more } ), "\n", $source;
    };

    is( $reply->()->{type}, 'ready', 'The worker says it is ready once it has loaded the profile' );

    foreach my $id ( 1 .. 2 ) {
        $send->( $id, "my \$x = 1;\n", budget_ms => 100 );
        my $tier = $reply->();
        is( $tier->{id}, $id, "Check $id gets a reply of its own" );
        ok( $tier->{final}, "Check $id is in one tier, since no policy here is dear" );
        like( $tier->{output}, qr/check 1 of this process/, "Check $id starts from a new state, as a new perlcritic would" )
          or diag explain $tier;
    }

    $send->( 3, "my \$x = 'SLOW';\n", budget_ms => 100 );
    print {$in} $json->encode( { type => 'cancel', id => 3 } ), "\n";
    is_deeply( $reply->(), { type => 'cancelled', id => 3 }, 'A cancel stops a check that is running' );

    # The server sends the next request when the last tier of a check arrives,
    # and the worker can still be waiting for the child of that check then.
    $send->( 5, "my \$x = 'SLOW';\n", budget_ms => 100 );
    $send->( 6, "my \$x = 1;\n",      budget_ms => 100 );
    print {$in} $json->encode( { type => 'cancel', id => 6 } ), "\n";
    is_deeply( $reply->(), { type => 'cancelled', id => 6 }, 'A cancel of a request that waits behind a running check is answered at once' );
    print {$in} $json->encode( { type => 'cancel', id => 5 } ), "\n";
    is_deeply( $reply->(), { type => 'cancelled', id => 5 }, 'and the running check can still be cancelled after it' );

    $send->( 4, "my \$x = 1;\n", budget_ms => 0 );
    my $tier = $reply->();
    ok( $tier->{final} && $tier->{id} == 4, 'The worker goes on after a cancel' );
    is_deeply( [ sort @{ $tier->{policies} } ], [qw{ NavigatorTest::CountsChecks NavigatorTest::Slow }], 'A tier names the policies that ran in it' );

    close $in;
    waitpid( $pid, 0 );
    is( $?, 0, 'The worker exits when its input ends' );
};

subtest 'a profile that does not load' => sub {
    plan skip_all => 'Perl::Critic is not installed' if !eval { require Perl::Critic; 1 };

    my $pid = open2( my $out, my $in, $^X, $wrapper, '--worker', '--profile', '/bogus/perlcriticrc' );
    my $reply = JSON::PP->new->decode( scalar <$out> );
    is( $reply->{type}, 'fatal', 'The worker says why it cannot start, rather than wait for requests' );
    like( $reply->{message}, qr{/bogus/perlcriticrc}, 'It names the profile' );
    close $in;
    waitpid( $pid, 0 );
};

done_testing();
