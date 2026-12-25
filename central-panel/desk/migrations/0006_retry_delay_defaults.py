from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [('desk', '0005_automatic_access_recovery')]

    operations = [
        migrations.AlterField(model_name='run', name='retry_delay',
            field=models.PositiveIntegerField(default=300)),
        migrations.AlterField(model_name='schedule', name='retry_delay',
            field=models.PositiveIntegerField(default=300)),
    ]
