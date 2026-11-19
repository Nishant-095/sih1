from django.contrib import admin
from .models import Source, Route, Basket, BasketWeight, Schedule, Run, Task, Attempt, Quote, Benchmark, Diagnostic, Audit, ApiKey


class BasketInline(admin.TabularInline):
    model = BasketWeight
    extra = 0


@admin.register(Basket)
class BasketAdmin(admin.ModelAdmin):
    inlines = [BasketInline]
    list_display = ['name', 'effective_from', 'active', 'base_start', 'base_end']


@admin.register(Source)
class SourceAdmin(admin.ModelAdmin):
    list_display = ['name', 'kind', 'enabled', 'live_enabled', 'policy_status', 'paused_reason']
    readonly_fields = ['adapter', 'modes', 'last_started_at', 'last_finished_at']


@admin.register(Quote)
class QuoteAdmin(admin.ModelAdmin):
    list_display = ['source', 'route', 'flight', 'collected_at', 'travel_date', 'window', 'total', 'quality']
    list_filter = ['source', 'quality', 'cabin']
    readonly_fields = [field.name for field in Quote._meta.fields]
    def has_add_permission(self, request):
        return False


for model in [Route, Schedule, Run, Task, Attempt, Benchmark, Diagnostic, Audit, ApiKey]:
    admin.site.register(model)
admin.site.site_header = 'APIx · Administration'
admin.site.site_title = 'APIx Admin'
