package Perl::Critic::Policy::NavigatorTest::CountsChecks;

# A policy for the tests of criticWrapper.pl.  It reports, on the first line of
# every document, how many documents this process checked, counting this one.
# A worker that ran each check in a new state reports 1 every time.  It also
# prints to STDOUT, as a careless policy might.

use strict;
use warnings;
use parent 'Perl::Critic::Policy';
use Perl::Critic::Utils qw{ :severities };

our $CHECKS = 0;

sub supported_parameters { return () }
sub default_severity     { return $SEVERITY_HIGHEST }
sub default_themes       { return () }
sub applies_to           { return 'PPI::Document' }

sub violates {
    my ( $self, $elem, $doc ) = @_;
    $CHECKS++;
    print "noise from a policy\n";
    my $first = $doc->find_first('PPI::Statement') or return;
    return $self->violation( "check $CHECKS of this process", 'none', $first );
}

1;
