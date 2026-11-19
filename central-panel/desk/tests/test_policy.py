from django.test import TestCase
from desk.services.catalog import bootstrap
from desk.models import Source
from desk.services.policy import inspect_robots, robots_rules, robots_allows


class SourcePolicyTests(TestCase):
    def setUp(self):
        bootstrap()
        self.source = Source.objects.get(pk='express')

    def test_booking_path_denial_is_not_overridden_by_homepage_allow(self):
        result = inspect_robots(self.source, fetch=lambda url: (200, 'User-agent: *\nDisallow: /en/book-flights/\n'))
        self.assertFalse(result['allowed'])

    def test_allow_and_crawl_delay_are_reported(self):
        result = inspect_robots(self.source, fetch=lambda url: (200, 'User-agent: *\nAllow: /\nCrawl-delay: 45\n'))
        self.assertTrue(result['allowed']); self.assertEqual(result['crawl_delay'], 45)

    def test_unavailable_robots_fail_closed_and_missing_file_is_distinct(self):
        self.assertFalse(inspect_robots(self.source, fetch=lambda url: (503, 'Unavailable'))['allowed'])
        self.assertTrue(inspect_robots(self.source, fetch=lambda url: (404, ''))['allowed'])

    def test_only_catalog_first_party_hosts_are_fetchable(self):
        self.source.homepage = 'https://127.0.0.1/private'
        with self.assertRaisesMessage(ValueError, 'catalog'):
            inspect_robots(self.source, fetch=lambda url: self.fail('Must not fetch unknown host'))

    def test_wildcards_query_and_longest_allow_precedence(self):
        rules,_=robots_rules('User-agent: *\nDisallow: /flights/search*\nAllow: /flights/search/help$\nDisallow: /*?secret=*')
        self.assertFalse(robots_allows(rules,'https://example.com/flights/search?route=DEL-BOM'))
        self.assertTrue(robots_allows(rules,'https://example.com/flights/search/help'))
        self.assertFalse(robots_allows(rules,'https://example.com/path?secret=token'))
        self.assertFalse(robots_allows(rules,'https://example.com/flights/search/help/other'))

    def test_specific_agent_groups_override_wildcard_and_merge(self):
        rules,_=robots_rules('User-agent: *\nDisallow: /\nUser-agent: APIxResearch\nAllow: /public\nUser-agent: APIxResearch\nDisallow: /private')
        self.assertTrue(robots_allows(rules,'https://example.com/public'))
        self.assertFalse(robots_allows(rules,'https://example.com/private'))

    def test_empty_disallow_and_equal_allow_are_permitted(self):
        rules,_=robots_rules('User-agent: *\nDisallow:\nDisallow: /shared\nAllow: /shared')
        self.assertTrue(robots_allows(rules,'https://example.com/anything'))
        self.assertTrue(robots_allows(rules,'https://example.com/shared'))
