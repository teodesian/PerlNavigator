package Perl::Critic::Policy::NavigatorTest::Slow;

# A policy for the tests of criticWrapper.pl.  It takes 3 seconds on a
# document that has the word SLOW in it, so that a test can cancel a check
# while it runs.  It reports nothing.

use strict;
use warnings;
use parent 'Perl::Critic::Policy';
use Perl::Critic::Utils qw{ :severities };

sub supported_parameters { return () }
sub default_severity     { return $SEVERITY_LOWEST }
sub default_themes       { return () }
sub applies_to           { return 'PPI::Document' }

sub violates {
    my ( $self, $elem, $doc ) = @_;
    sleep 3 if $doc->serialize() =~ m/SLOW/;
    return;
}

1;
