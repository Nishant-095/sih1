from django.db import migrations


ADAPTERS = {'airindia': 'airindia-collector', 'express': 'airindia-express-collector',
    'akasa': 'akasa-collector', 'indigo': 'indigo-collector', 'spicejet': 'spicejet-collector'}


def enable_virtual_display(apps, schema_editor):
    Source = apps.get_model('desk', 'Source')
    for slug, adapter in ADAPTERS.items():
        source = Source.objects.filter(pk=slug, adapter=adapter, kind='airline').first()
        if source and 'background' not in source.modes:
            source.modes = [*source.modes, 'background']
            source.save(update_fields=['modes'])


def remove_virtual_display(apps, schema_editor):
    Source = apps.get_model('desk', 'Source')
    for slug, adapter in ADAPTERS.items():
        if slug != 'spicejet':
            source = Source.objects.filter(pk=slug, adapter=adapter, kind='airline').first()
            if source:
                source.modes = [mode for mode in source.modes if mode != 'background']
                source.save(update_fields=['modes'])


class Migration(migrations.Migration):
    dependencies = [('desk', '0007_source_proxy_route')]
    operations = [migrations.RunPython(enable_virtual_display, remove_virtual_display)]
