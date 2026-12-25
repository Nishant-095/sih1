from django.contrib import admin
from django.contrib.auth import views as auth_views
from django.urls import path
from desk import views

urlpatterns = [
    path('', views.panel, name='panel'),
    path('setup/', views.setup, name='setup'),
    path('login/', auth_views.LoginView.as_view(template_name='desk/login.html'), name='login'),
    path('logout/', auth_views.LogoutView.as_view(), name='logout'),
    path('admin/', admin.site.urls),
    path('health/', views.health),
    path('collectors/<slug:source_slug>/', views.panel, {'section': 'collectors'}),
    path('workspace/<slug:section>/', views.panel),
    path('api/v1/state/', views.state),
    path('api/v1/runs/', views.runs),
    path('api/v1/runs/<uuid:run_id>/', views.read_run),
    path('api/v1/runs/<uuid:run_id>/events/', views.events),
    path('api/v1/runs/<uuid:run_id>/<str:action>/', views.runs),
    path('api/v1/quotes/', views.quotes),
    path('api/v1/quotes/export/', views.export_quotes),
    path('api/v1/analytics/<slug:kind>/', views.analytics),
    path('api/v1/schedules/', views.schedules),
    path('api/v1/schedules/<int:schedule_id>/', views.schedules),
    path('api/v1/sources/<slug:slug>/', views.source_update),
    path('api/v1/sources/<slug:slug>/policy/', views.source_policy),
    path('api/v1/basket/', views.basket),
    path('api/v1/diagnostics/', views.diagnostics),
    path('api/v1/benchmarks/import/', views.upload_benchmark),
    path('api/v1/tasks/<int:task_id>/evidence/', views.evidence),
    path('api/v1/tasks/<int:task_id>/screenshot/', views.screenshot),
    path('api/v1/audit/', views.audit),
]
