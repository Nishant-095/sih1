from unittest.mock import patch
from django.test import SimpleTestCase
from desk.services.resources import collection_capacity, device_resources, GIB


class CapacityTests(SimpleTestCase):
    def plan(self, total=7, available=3, cpus=4, **options):
        return collection_capacity(resources={'total_bytes':int(total*GIB),
            'available_bytes':int(available*GIB),'cpu_count':cpus},maximum=options.pop('maximum','auto'),**options)

    def test_this_device_uses_two_agents_and_smaller_devices_use_one(self):
        self.assertEqual(self.plan()['source_workers'],5)
        self.assertEqual(self.plan()['max_agents'],2)
        self.assertEqual(self.plan(total=4)['max_agents'],1)
        self.assertEqual(self.plan(total=16,available=8,cpus=8)['max_agents'],3)
        self.assertEqual(self.plan(total=16,cpus=1)['max_agents'],1)

    def test_live_ram_pressure_does_not_allocate_swap_as_browser_memory(self):
        self.assertEqual(self.plan(available=1)['launchable_now'],0)
        self.assertEqual(self.plan(available=2)['launchable_now'],1)
        self.assertEqual(self.plan(available=3)['launchable_now'],2)

    def test_operator_upper_bounds_never_exceed_hardware(self):
        self.assertEqual(self.plan(maximum=1)['max_agents'],1)
        self.assertEqual(self.plan(maximum=3)['max_agents'],2)
        self.assertEqual(self.plan(source_workers=1)['source_workers'],1)
        self.assertEqual(self.plan(source_workers=5)['max_agents'],2)
        for key in ['source_workers','maximum']:
            with self.subTest(key=key),self.assertRaises(ValueError):self.plan(**{key:'invalid'})

    def test_container_limit_and_usage_constrain_host_memory(self):
        files={'/proc/meminfo':f'MemTotal: {16*GIB//1024} kB\nMemAvailable: {8*GIB//1024} kB\n',
            '/proc/self/cgroup':'0::/test\n','/sys/fs/cgroup/test/memory.max':str(4*GIB),
            '/sys/fs/cgroup/test/memory.current':str(3*GIB)}
        def read(path):
            if str(path) not in files:raise FileNotFoundError()
            return files[str(path)]
        with patch('desk.services.resources.Path.read_text',read):data=device_resources()
        self.assertEqual(data['total_bytes'],4*GIB)
        self.assertEqual(data['available_bytes'],GIB)
        self.assertEqual(collection_capacity(resources=data,maximum='auto')['max_agents'],1)

    def test_intermediate_cgroup_limit_applies_even_when_leaf_is_unlimited(self):
        files={'/proc/meminfo':f'MemTotal: {16*GIB//1024} kB\nMemAvailable: {8*GIB//1024} kB\n',
            '/proc/self/cgroup':'0::/app.slice/job.scope\n',
            '/sys/fs/cgroup/app.slice/job.scope/memory.max':'max',
            '/sys/fs/cgroup/app.slice/memory.max':str(4*GIB),
            '/sys/fs/cgroup/app.slice/memory.current':str(3*GIB)}
        def read(path):
            if str(path) not in files:raise FileNotFoundError()
            return files[str(path)]
        with patch('desk.services.resources.Path.read_text',read):data=device_resources()
        self.assertEqual(data['total_bytes'],4*GIB)
        self.assertEqual(data['available_bytes'],GIB)
