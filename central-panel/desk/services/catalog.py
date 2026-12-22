from decimal import Decimal
from django.db import transaction
from desk.models import Source, Route, Basket, BasketWeight

SOURCES = [
    ('indigo', 'IndiGo', 'indigo-collector', 'https://www.goindigo.in/'),
    ('airindia', 'Air India', 'airindia-collector', 'https://www.airindia.com/'),
    ('express', 'Air India Express', 'airindia-express-collector', 'https://www.airindiaexpress.com/'),
    ('akasa', 'Akasa Air', 'akasa-collector', 'https://www.akasaair.com/'),
    ('spicejet', 'SpiceJet', 'spicejet-collector', 'https://www.spicejet.com/'),
]
OTAS = [('makemytrip', 'MakeMyTrip', 'https://www.makemytrip.com/'),
    ('yatra', 'Yatra', 'https://www.yatra.com/'), ('easemytrip', 'EaseMyTrip', 'https://www.easemytrip.com/'),
    ('cleartrip', 'Cleartrip', 'https://www.cleartrip.com/'), ('ixigo', 'Ixigo', 'https://www.ixigo.com/'),
    ('goibibo', 'Goibibo', 'https://www.goibibo.com/')]
CITIES = {'DEL': 'New Delhi', 'BOM': 'Mumbai', 'BLR': 'Bengaluru', 'CCU': 'Kolkata',
    'HYD': 'Hyderabad', 'MAA': 'Chennai', 'PNQ': 'Pune', 'AMD': 'Ahmedabad', 'COK': 'Kochi', 'GAU': 'Guwahati'}
ROUTES = ['DEL-BOM', 'DEL-BLR', 'BOM-BLR', 'DEL-CCU', 'BLR-HYD', 'MAA-DEL', 'DEL-HYD', 'BLR-CCU', 'BOM-MAA']
WINDOWS = [1, 7, 15, 30, 45]


@transaction.atomic
def bootstrap():
    for slug, name, adapter, homepage in SOURCES:
        Source.objects.get_or_create(slug=slug, defaults={'name': name, 'adapter': adapter, 'live_enabled': True,
            'min_interval': 10, 'auto_recover': True,
            'homepage': homepage, 'robots_url': homepage.rstrip('/') + '/robots.txt',
            'modes': ['headless', 'headed', 'background']})
    for slug, name, homepage in OTAS:
        Source.objects.get_or_create(slug=slug, defaults={'name': name, 'kind': 'ota',
            'homepage': homepage, 'robots_url': homepage.rstrip('/') + '/robots.txt', 'modes': [],
            'policy_note': 'Live adapter and dataset verifier are not configured. This source is an extension slot.'})
    Source.objects.filter(kind='ota', policy_note='Provenance-bearing data import available. Live adapter not configured.').update(
        policy_note='Live adapter and dataset verifier are not configured. This source is an extension slot.')
    routes = []
    for code in ROUTES:
        origin, destination = code.split('-')
        route, _ = Route.objects.get_or_create(origin=origin, destination=destination,
            defaults={'origin_city': CITIES.get(origin, origin), 'destination_city': CITIES.get(destination, destination)})
        routes.append(route)
    if not Basket.objects.exists():
        basket = Basket.objects.create(name='Domestic reference basket · v1', windows=WINDOWS,
            provenance='Configurable equal weights for the prototype. These are not prescribed PSD or DGCA passenger-share weights.')
        BasketWeight.objects.bulk_create([BasketWeight(basket=basket, route=r, weight=Decimal('1')) for r in routes])
