import uuid
from django.conf import settings
from django.core.validators import MinValueValidator, MaxValueValidator
from django.db import models
from django.utils import timezone


class Source(models.Model):
    slug = models.SlugField(primary_key=True)
    name = models.CharField(max_length=80)
    kind = models.CharField(max_length=12, default='airline')
    adapter = models.CharField(max_length=80, blank=True)
    homepage = models.URLField()
    enabled = models.BooleanField(default=True)
    live_enabled = models.BooleanField(default=False)
    modes = models.JSONField(default=list)
    min_interval = models.PositiveIntegerField(default=10, validators=[MinValueValidator(10)])
    policy_status = models.CharField(max_length=20, default='unreviewed')
    robots_url = models.URLField(blank=True)
    terms_url = models.URLField(blank=True)
    policy_note = models.TextField(blank=True)
    robots_report = models.JSONField(default=dict, blank=True)
    robots_checked_at = models.DateTimeField(null=True, blank=True)
    reviewed_at = models.DateTimeField(null=True, blank=True)
    paused_reason = models.CharField(max_length=80, blank=True)
    paused_at = models.DateTimeField(null=True, blank=True)
    auto_recover = models.BooleanField(default=False)
    recovery_next_at = models.DateTimeField(null=True, blank=True)
    recovery_failures = models.PositiveIntegerField(default=0)
    proxy_route_id = models.CharField(max_length=32, blank=True)
    recovery_probe_task = models.ForeignKey('Task', null=True, blank=True,
        on_delete=models.SET_NULL, related_name='recovery_sources')
    last_started_at = models.DateTimeField(null=True, blank=True)
    last_finished_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        ordering = ['name']

    def __str__(self):
        return self.name


class Route(models.Model):
    origin = models.CharField(max_length=3)
    destination = models.CharField(max_length=3)
    origin_city = models.CharField(max_length=60, blank=True)
    destination_city = models.CharField(max_length=60, blank=True)
    enabled = models.BooleanField(default=True)

    class Meta:
        ordering = ['origin', 'destination']
        constraints = [models.UniqueConstraint(fields=['origin', 'destination'], name='unique_route')]

    def __str__(self):
        return f'{self.origin}–{self.destination}'


class Basket(models.Model):
    name = models.CharField(max_length=120)
    provenance = models.TextField()
    source_url = models.URLField(blank=True)
    effective_from = models.DateField(default=timezone.localdate)
    base_start = models.DateField(null=True, blank=True)
    base_end = models.DateField(null=True, blank=True)
    active = models.BooleanField(default=True)
    windows = models.JSONField(default=list)
    min_coverage = models.FloatField(default=0.7, validators=[MinValueValidator(0), MaxValueValidator(1)])
    created_at = models.DateTimeField(auto_now_add=True)

    def __str__(self):
        return self.name


class BasketWeight(models.Model):
    basket = models.ForeignKey(Basket, on_delete=models.CASCADE, related_name='weights')
    route = models.ForeignKey(Route, on_delete=models.PROTECT)
    weight = models.DecimalField(max_digits=14, decimal_places=8, validators=[MinValueValidator(0.00000001)])

    class Meta:
        constraints = [models.UniqueConstraint(fields=['basket', 'route'], name='unique_basket_route')]


class Schedule(models.Model):
    name = models.CharField(max_length=120)
    enabled = models.BooleanField(default=True)
    sources = models.JSONField(default=list)
    routes = models.JSONField(default=list)
    windows = models.JSONField(default=list)
    browser_mode = models.CharField(max_length=12, default='headless')
    concurrency = models.PositiveIntegerField(default=1)
    auto_retry = models.BooleanField(default=True)
    max_attempts = models.PositiveIntegerField(default=2)
    retry_delay = models.PositiveIntegerField(default=300)
    frequency = models.CharField(max_length=12, default='daily')
    interval_minutes = models.PositiveIntegerField(default=1440)
    local_time = models.TimeField(default='08:00')
    timezone_name = models.CharField(max_length=60, default='Asia/Kolkata')
    weekdays = models.JSONField(default=list)
    next_run_at = models.DateTimeField(null=True, blank=True)
    last_run_at = models.DateTimeField(null=True, blank=True)
    last_error = models.TextField(blank=True)
    created_by = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True)
    created_at = models.DateTimeField(auto_now_add=True)


class Run(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    name = models.CharField(max_length=140, default='Fare collection')
    status = models.CharField(max_length=20, default='queued', db_index=True)
    browser_mode = models.CharField(max_length=12, default='headless')
    concurrency = models.PositiveIntegerField(default=1)
    auto_retry = models.BooleanField(default=True)
    max_attempts = models.PositiveIntegerField(default=2)
    retry_delay = models.PositiveIntegerField(default=300)
    plan = models.JSONField(default=dict)
    schedule = models.ForeignKey(Schedule, null=True, blank=True, on_delete=models.SET_NULL)
    retry_of = models.ForeignKey('self', null=True, blank=True, on_delete=models.SET_NULL)
    created_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, on_delete=models.SET_NULL)
    created_at = models.DateTimeField(default=timezone.now)
    started_at = models.DateTimeField(null=True, blank=True)
    finished_at = models.DateTimeField(null=True, blank=True)
    stop_requested = models.BooleanField(default=False)
    worker_id = models.CharField(max_length=64, blank=True)
    note = models.TextField(blank=True)

    class Meta:
        ordering = ['-created_at']


class Task(models.Model):
    run = models.ForeignKey(Run, on_delete=models.CASCADE, related_name='tasks')
    source = models.ForeignKey(Source, on_delete=models.PROTECT)
    route = models.ForeignKey(Route, on_delete=models.PROTECT)
    travel_date = models.DateField()
    window = models.PositiveIntegerField()
    status = models.CharField(max_length=20, default='queued', db_index=True)
    stage = models.CharField(max_length=80, default='queued')
    worker = models.CharField(max_length=80, blank=True)
    attempt_count = models.PositiveIntegerField(default=0)
    next_retry_at = models.DateTimeField(null=True, blank=True)
    cause_code = models.CharField(max_length=80, blank=True)
    cause_detail = models.TextField(blank=True)
    evidence_verified = models.BooleanField(default=False)
    evidence_path = models.TextField(blank=True)
    verification = models.JSONField(default=dict)
    collected_at = models.DateTimeField(null=True, blank=True)
    started_at = models.DateTimeField(null=True, blank=True)
    finished_at = models.DateTimeField(null=True, blank=True)
    external_id = models.CharField(max_length=160, blank=True)

    class Meta:
        ordering = ['id']
        constraints = [models.UniqueConstraint(fields=['run', 'source', 'route', 'travel_date'], name='unique_run_query')]


class Attempt(models.Model):
    task = models.ForeignKey(Task, on_delete=models.CASCADE, related_name='attempts')
    number = models.PositiveIntegerField()
    status = models.CharField(max_length=20, default='running')
    cause_code = models.CharField(max_length=80, blank=True)
    cause_detail = models.TextField(blank=True)
    started_at = models.DateTimeField(default=timezone.now)
    finished_at = models.DateTimeField(null=True, blank=True)
    evidence_path = models.TextField(blank=True)
    verification = models.JSONField(default=dict)

    class Meta:
        constraints = [models.UniqueConstraint(fields=['task', 'number'], name='unique_attempt')]


class Event(models.Model):
    run = models.ForeignKey(Run, on_delete=models.CASCADE, related_name='events')
    task = models.ForeignKey(Task, null=True, blank=True, on_delete=models.CASCADE)
    at = models.DateTimeField(default=timezone.now)
    kind = models.CharField(max_length=40, default='stage')
    stage = models.CharField(max_length=80, blank=True)
    message = models.TextField(blank=True)
    severity = models.CharField(max_length=12, default='info')

    class Meta:
        ordering = ['-id']


class Quote(models.Model):
    fingerprint = models.CharField(max_length=64, unique=True)
    task = models.ForeignKey(Task, on_delete=models.PROTECT, related_name='quotes')
    source = models.ForeignKey(Source, on_delete=models.PROTECT)
    route = models.ForeignKey(Route, on_delete=models.PROTECT)
    collected_at = models.DateTimeField(db_index=True)
    travel_date = models.DateField(db_index=True)
    window = models.PositiveIntegerField(db_index=True)
    carrier = models.CharField(max_length=12)
    flight = models.CharField(max_length=200)
    departure = models.CharField(max_length=40, blank=True)
    arrival = models.CharField(max_length=40, blank=True)
    cabin = models.CharField(max_length=40, default='economy')
    currency = models.CharField(max_length=3, default='INR')
    base_fare = models.DecimalField(max_digits=14, decimal_places=2, null=True, blank=True)
    taxes_fees = models.DecimalField(max_digits=14, decimal_places=2, null=True, blank=True)
    udf = models.DecimalField(max_digits=14, decimal_places=2, null=True, blank=True)
    convenience_fee = models.DecimalField(max_digits=14, decimal_places=2, null=True, blank=True)
    total = models.DecimalField(max_digits=14, decimal_places=2)
    full_total = models.DecimalField(max_digits=14, decimal_places=2, null=True, blank=True)
    components = models.JSONField(default=list)
    quality = models.CharField(max_length=20, default='accepted', db_index=True)
    quality_notes = models.JSONField(default=list)
    raw = models.JSONField(default=dict)

    class Meta:
        ordering = ['-collected_at', 'total']
        indexes = [models.Index(fields=['route', 'window', 'collected_at'])]


class Benchmark(models.Model):
    month = models.DateField()
    route = models.ForeignKey(Route, null=True, blank=True, on_delete=models.PROTECT)
    average_fare = models.DecimalField(max_digits=14, decimal_places=2)
    source_url = models.URLField()
    publisher = models.CharField(max_length=100, default='DGCA')
    methodology = models.TextField()
    imported_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [models.UniqueConstraint(fields=['month', 'route', 'source_url'], name='unique_benchmark')]


class Diagnostic(models.Model):
    source = models.ForeignKey(Source, on_delete=models.PROTECT)
    status = models.CharField(max_length=20, default='queued')
    created_at = models.DateTimeField(default=timezone.now)
    started_at = models.DateTimeField(null=True, blank=True)
    finished_at = models.DateTimeField(null=True, blank=True)
    exit_code = models.IntegerField(null=True, blank=True)
    summary = models.TextField(blank=True)
    log_file = models.TextField(blank=True)
    created_by = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, on_delete=models.SET_NULL)


class WorkerHeartbeat(models.Model):
    id = models.CharField(primary_key=True, max_length=64)
    pid = models.PositiveIntegerField()
    host = models.CharField(max_length=120)
    started_at = models.DateTimeField(default=timezone.now)
    last_seen = models.DateTimeField(default=timezone.now)
    status = models.CharField(max_length=20, default='idle')


class Audit(models.Model):
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, on_delete=models.SET_NULL)
    action = models.CharField(max_length=80)
    target = models.CharField(max_length=160, blank=True)
    detail = models.JSONField(default=dict)
    at = models.DateTimeField(default=timezone.now)

    class Meta:
        ordering = ['-id']


class ApiKey(models.Model):
    name = models.CharField(max_length=100)
    prefix = models.CharField(max_length=12)
    digest = models.CharField(max_length=64, unique=True)
    active = models.BooleanField(default=True)
    created_at = models.DateTimeField(default=timezone.now)
    last_used_at = models.DateTimeField(null=True, blank=True)
