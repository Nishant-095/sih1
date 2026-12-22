import heapq
from collections import Counter
from django.test import SimpleTestCase
from desk.services.dispatch import CarrierTurns


class CarrierTurnTests(SimpleTestCase):
    def groups(self):
        return {source:[(route, window) for route in range(9) for window in [1,7,15,30,45]]
            for source in ['airindia','express','akasa','indigo','spicejet']}

    def drain(self, seed):
        groups=self.groups();queue=CarrierTurns(groups,seed);order=[]
        while queue:
            source,task=queue.take(set(groups));order.append((source,task));queue.complete(source)
        return order

    def test_all_225_combinations_once_and_one_turn_per_airline_per_round(self):
        order=self.drain('full225')
        self.assertEqual(len(order),225)
        self.assertEqual(len(set(order)),225)
        self.assertEqual(Counter(s for s,t in order),{s:45 for s in self.groups()})
        for offset in range(0,225,5):
            self.assertEqual({s for s,t in order[offset:offset+5]},set(self.groups()))
        self.assertNotEqual([t for s,t in order if s=='airindia'],self.groups()['airindia'])
        self.assertEqual(order,self.drain('full225'))
        self.assertNotEqual(order,self.drain('another-run'))

    def test_fast_airline_cannot_repeat_before_the_other_airline_has_a_turn(self):
        queue=CarrierTurns({'fast':[1,2],'slow':[3,4]},'spacing')
        self.assertEqual(queue.take({'fast'})[0],'fast');queue.complete('fast')
        self.assertIsNone(queue.take({'fast'}))
        self.assertEqual(queue.take({'slow'})[0],'slow');queue.complete('slow')
        self.assertEqual(queue.take({'fast'})[0],'fast')

    def test_blocked_airline_is_removed_without_consuming_remaining_turns(self):
        queue=CarrierTurns({'blocked':[1,2,3],'a':[4,5,6],'b':[7,8,9]},'blocked')
        first=queue.take({'blocked'});queue.complete('blocked')
        self.assertEqual(len(queue.remove('blocked')),2)
        rest=[]
        while queue:
            source,task=queue.take({'a','b'});rest.append((source,task));queue.complete(source)
        self.assertEqual(len(rest),6)
        self.assertEqual({s for s,t in rest},{'a','b'})

    def test_two_agent_225_query_simulation_preserves_cooldowns_and_fairness(self):
        groups=self.groups();queue=CarrierTurns(groups,'timed225')
        intervals=dict(zip(groups,[120,120,60,20,20]))
        ready_at={s:0 for s in groups};busy=[];free=[1,2];now=0;sequence=0;trace=[];finished={}
        while queue or busy:
            while busy and busy[0][0]<=now:
                end,index,source,task,agent=heapq.heappop(busy)
                queue.complete(source);free.append(agent);ready_at[source]=end+intervals[source]
                finished[(source,task)]=end
            while free and queue:
                chosen=queue.take({s for s in groups if ready_at[s]<=now})
                if not chosen:break
                source,task=chosen;agent=free.pop(0)
                self.assertNotIn(source,{item[2] for item in busy})
                trace.append((source,task,now,agent));sequence+=1
                heapq.heappush(busy,(now+7+task[0]%5,sequence,source,task,agent))
                self.assertLessEqual(len(busy),2)
            next_times=[busy[0][0]] if busy else []
            if free and queue:
                next_times.extend(ready_at[s] for s in queue.round if s not in queue.inflight and ready_at[s]>now)
            if next_times:now=min(next_times)
            else:self.assertFalse(queue or busy)
        self.assertEqual(len(trace),225);self.assertEqual(len({(s,t) for s,t,n,a in trace}),225)
        self.assertEqual({a for s,t,n,a in trace},{1,2})
        previous={}
        for source,task,start,agent in trace:
            if source in previous:self.assertGreaterEqual(start,finished[(source,previous[source])]+intervals[source])
            previous[source]=task
        for offset in range(0,225,5):self.assertEqual({s for s,t,n,a in trace[offset:offset+5]},set(groups))


from desk.services.dispatch import CarrierWaves


class CarrierWaveTests(SimpleTestCase):
    sources = ['airindia', 'express', 'akasa', 'indigo', 'spicejet']

    def test_exact_25_queries_complete_in_2_2_1_waves_per_route(self):
        queue = CarrierWaves([{s:(route, s) for s in self.sources} for route in range(5)])
        seen = []
        for route in range(5):
            for wave in [self.sources[:2], self.sources[2:4], self.sources[4:]]:
                active = [queue.take(set(self.sources)) for _ in wave]
                self.assertEqual(active, [(s,(route,s)) for s in wave])
                self.assertIsNone(queue.take(set(self.sources)))
                queue.complete(wave[0])
                if len(wave) == 2:
                    # One search finishing cannot start another wave.
                    self.assertIsNone(queue.take(set(self.sources)))
                    queue.complete(wave[1])
                seen.extend(active)
        self.assertIsNone(queue.take(set(self.sources)))
        self.assertFalse(queue)
        self.assertEqual(len(set(seen)),25)

    def test_cooling_wave_peer_holds_next_wave_without_repeating_fast_airline(self):
        queue=CarrierWaves([{s:s for s in self.sources}])
        self.assertEqual(queue.take({'airindia'}),('airindia','airindia'))
        queue.complete('airindia')
        self.assertIsNone(queue.take({'airindia','akasa','indigo','spicejet'}))
        self.assertEqual(queue.take({'express'}),('express','express'))
        queue.complete('express')
        self.assertEqual(queue.take({'akasa'}),('akasa','akasa'))

    def test_removing_blocked_airline_preserves_inflight_wave_barrier(self):
        queue=CarrierWaves([{s:(route,s) for s in self.sources} for route in range(2)])
        queue.take(set(self.sources));queue.take(set(self.sources))
        self.assertEqual(queue.remove('airindia'),[(1,'airindia')])
        queue.complete('airindia')
        self.assertIsNone(queue.take(set(self.sources)))
        queue.complete('express')
        self.assertEqual(queue.take(set(self.sources)),('akasa',(0,'akasa')))
        self.assertEqual(queue.remove('indigo'),[(0,'indigo'),(1,'indigo')])
        self.assertIsNone(queue.take(set(self.sources)))
        queue.complete('akasa')
        self.assertEqual(queue.take(set(self.sources)),('spicejet',(0,'spicejet')))

    def test_225_queries_respect_completion_barriers_cooldowns_and_two_agents(self):
        cohorts=[{s:(route,window) for s in self.sources} for route in range(9) for window in [1,7,15,30,45]]
        queue=CarrierWaves(cohorts)
        ready_at=dict.fromkeys(self.sources,0);intervals=dict(zip(self.sources,[120,120,20,60,20]))
        busy=[];trace=[];now=0;sequence=0;last_finished={}
        while queue or busy:
            while busy and busy[0][0]<=now:
                end,index,source=heapq.heappop(busy)
                queue.complete(source);ready_at[source]=end+intervals[source];last_finished[source]=end
            while len(busy)<2 and queue:
                chosen=queue.take({s for s in self.sources if ready_at[s]<=now})
                if chosen is None:break
                source,key=chosen
                if source in last_finished:self.assertGreaterEqual(now,last_finished[source]+intervals[source])
                self.assertNotIn(source,[item[2] for item in busy])
                sequence+=1
                end=now+5+self.sources.index(source)*3
                trace.append((source,key,now,end));heapq.heappush(busy,(end,sequence,source))
            self.assertLessEqual(len(busy),2)
            deadlines=[x[0] for x in busy]+[x for x in ready_at.values() if x>now]
            if deadlines:now=min(deadlines)
            else:self.assertFalse(queue or busy)
        self.assertEqual(len(trace),225)
        self.assertEqual(len({(s,k) for s,k,_,_ in trace}),225)
        for offset in range(0,225,5):
            cohort=trace[offset:offset+5]
            self.assertEqual([s for s,k,a,b in cohort],self.sources)
            self.assertEqual(len({k for s,k,a,b in cohort}),1)
            self.assertGreaterEqual(cohort[2][2],max(x[3] for x in cohort[:2]))
            self.assertGreaterEqual(cohort[4][2],max(x[3] for x in cohort[2:4]))
            if offset:self.assertGreaterEqual(cohort[0][2],trace[offset-1][3])

    def test_single_agent_fallback_keeps_same_route_until_all_airlines_finish(self):
        queue=CarrierWaves([{s:(r,s) for s in self.sources} for r in range(2)],wave_size=1)
        for r in range(2):
            for source in self.sources:
                self.assertEqual(queue.take(set(self.sources)),(source,(r,source)))
                self.assertIsNone(queue.take(set(self.sources)))
                queue.complete(source)
        self.assertIsNone(queue.take(set(self.sources)))
        self.assertFalse(queue)


from desk.services.dispatch import AIRLINE_ROTATION, CarrierRotation
from desk.services.dispatch import PAIRED_AIRLINE_ROTATION, CarrierPairs


class PairedCarrierTests(SimpleTestCase):
    sources = list(PAIRED_AIRLINE_ROTATION)

    def test_route_followups_are_removed_once_without_consuming_another_route(self):
        queue=CarrierPairs([{'indigo':('DEL-BOM',day)} for day in [1,7,15,30,45]]+
            [{'indigo':('DEL-BLR',1)}],wave_size=1)
        self.assertEqual(queue.take({'indigo'}),('indigo',('DEL-BOM',1)))
        followups=[('DEL-BOM',day) for day in [7,15,30,45]]
        self.assertEqual(queue.take_followups('indigo',followups),followups)
        self.assertEqual(queue.take_followups('indigo',followups),[])
        self.assertIsNone(queue.take({'indigo'}))
        queue.complete('indigo')
        self.assertEqual(queue.take({'indigo'}),('indigo',('DEL-BLR',1)))

    def test_air_india_spicejet_start_together_and_both_finish_before_switching(self):
        queue=CarrierPairs([{s:(r,s) for s in self.sources} for r in range(2)])
        ready=set(self.sources)
        self.assertEqual(queue.take(ready),('airindia',(0,'airindia')))
        self.assertEqual(queue.take(ready),('spicejet',(0,'spicejet')))
        queue.complete('spicejet')
        self.assertIsNone(queue.take(ready))
        queue.complete('airindia')
        self.assertEqual(queue.take(ready),('akasa',(0,'akasa')))
        self.assertEqual(queue.take(ready),('express',(0,'express')))
        queue.complete('akasa')
        self.assertIsNone(queue.take(ready))
        queue.complete('express')
        self.assertEqual(queue.take(ready),('indigo',(0,'indigo')))
        self.assertEqual(queue.take(ready),('airindia',(1,'airindia')))

    def test_cooling_or_removed_carrier_does_not_reserve_next_pair(self):
        queue=CarrierPairs([{s:(r,s) for s in self.sources} for r in range(2)])
        ready=set(self.sources)-{'airindia'}
        self.assertEqual(queue.take(ready),('spicejet',(0,'spicejet')))
        self.assertEqual(queue.remove('akasa'),[(0,'akasa'),(1,'akasa')])
        self.assertIsNone(queue.take(ready))
        queue.complete('spicejet')
        self.assertEqual(queue.take(ready),('express',(0,'express')))
        self.assertEqual(queue.take(ready),('indigo',(0,'indigo')))

    def test_live_resume_and_access_probe_keep_pair_barrier(self):
        queue=CarrierPairs([{'airindia':1,'spicejet':2,'indigo':3}])
        queue.take(set(self.sources));queue.take(set(self.sources))
        queue.complete('airindia')
        queue.enqueue('airindia',4);queue.enqueue('airindia',4)
        queue.ensure_front('indigo',5)
        self.assertIsNone(queue.take(set(self.sources)))
        queue.complete('spicejet')
        self.assertEqual(queue.take(set(self.sources)),('indigo',5))
        self.assertEqual(queue.take(set(self.sources)),('airindia',4))
        queue.complete('indigo');queue.complete('airindia')
        self.assertEqual(queue.take(set(self.sources)),('indigo',3))

    def test_225_queries_observe_every_pair_barrier_cooldown_and_source_order(self):
        expected=[(r,w) for r in range(9) for w in [1,7,15,30,45]]
        queue=CarrierPairs([{s:key for s in self.sources} for key in expected])
        ready_at=dict.fromkeys(self.sources,0)
        intervals=dict(zip(self.sources,[70,70,70,70,70]))
        busy=[];trace=[];now=0;sequence=0;wave_end=0;last_start={}
        while queue or busy:
            while busy and busy[0][0]<=now:
                end,index,source=heapq.heappop(busy);queue.complete(source)
            starting_new_pair=not queue.inflight and not queue.wave
            while len(busy)<2 and queue:
                chosen=queue.take({s for s in self.sources if ready_at[s]<=now})
                if chosen is None:break
                source,key=chosen
                self.assertGreaterEqual(now,wave_end)
                self.assertNotIn(source,[item[2] for item in busy])
                if source in last_start:self.assertGreaterEqual(now,last_start[source]+intervals[source])
                last_start[source]=now;ready_at[source]=now+intervals[source]
                sequence+=1;end=now+5+self.sources.index(source)*3
                trace.append((source,key,now,end));heapq.heappush(busy,(end,sequence,source))
            if starting_new_pair and busy:wave_end=max(item[0] for item in busy)
            self.assertLessEqual(len(busy),2)
            deadlines=[item[0] for item in busy]+[at for at in ready_at.values() if at>now]
            if deadlines:now=min(deadlines)
            else:self.assertFalse(queue or busy)
        self.assertEqual(len(trace),225)
        self.assertEqual(len({(source,key) for source,key,_,_ in trace}),225)
        for source in self.sources:
            self.assertEqual([key for own,key,_,_ in trace if own==source],expected)

    def test_single_agent_never_starts_before_previous_search_completes(self):
        queue=CarrierPairs([{'airindia':1,'spicejet':2}],wave_size=1)
        self.assertEqual(queue.take({'airindia','spicejet'}),('airindia',1))
        self.assertIsNone(queue.take({'airindia','spicejet'}))
        queue.complete('airindia')
        self.assertEqual(queue.take({'airindia','spicejet'}),('spicejet',2))
        queue.complete('spicejet')
        self.assertFalse(queue)


class RollingCarrierTests(SimpleTestCase):
    sources=list(AIRLINE_ROTATION)

    def test_user_example_moves_a_finished_agent_without_waiting_for_its_peer(self):
        queue=CarrierRotation([{s:(r,s) for s in self.sources} for r in range(2)])
        ready=set(self.sources)
        self.assertEqual(queue.take(ready),('akasa',(0,'akasa')))
        self.assertEqual(queue.take(ready),('airindia',(0,'airindia')))
        queue.complete('akasa')
        self.assertEqual(queue.take(ready),('indigo',(0,'indigo')))
        queue.complete('airindia')
        self.assertEqual(queue.take(ready),('express',(0,'express')))
        queue.complete('indigo')
        self.assertEqual(queue.take(ready),('spicejet',(0,'spicejet')))
        queue.complete('express')
        self.assertEqual(queue.take(ready),('akasa',(1,'akasa')))
        self.assertIn('spicejet',queue.inflight)

    def test_cooling_airline_does_not_stall_other_airlines_next_queries(self):
        queue=CarrierRotation([{s:(r,s) for s in self.sources} for r in range(2)])
        ready=set(self.sources)-{'airindia'}
        for route in range(2):
            for source in ['akasa','indigo','express','spicejet']:
                self.assertEqual(queue.take(ready),(source,(route,source)));queue.complete(source)
        self.assertIsNone(queue.take(ready))
        self.assertEqual(queue.take({'airindia'}),('airindia',(0,'airindia')))

    def test_225_queries_rotate_without_duplicates_overlap_or_cooldown_violations(self):
        queue=CarrierRotation([{s:(r,w) for s in self.sources} for r in range(9) for w in [1,7,15,30,45]])
        ready_at=dict.fromkeys(self.sources,0);intervals=dict(zip(self.sources,[20,120,60,120,20]))
        busy=[];trace=[];now=0;sequence=0;last_launch={}
        while queue or busy:
            while busy and busy[0][0]<=now:
                end,index,source=heapq.heappop(busy)
                queue.complete(source)
            while len(busy)<2 and queue:
                chosen=queue.take({s for s in self.sources if ready_at[s]<=now})
                if chosen is None:
                    self.assertFalse(any(queue.pending.get(s) for s in self.sources
                        if ready_at[s]<=now and s not in queue.inflight))
                    break
                source,key=chosen
                self.assertNotIn(source,[item[2] for item in busy])
                if source in last_launch:self.assertGreaterEqual(now,last_launch[source]+intervals[source])
                last_launch[source]=now;ready_at[source]=now+intervals[source]
                sequence+=1;end=now+5+self.sources.index(source)*3
                trace.append((source,key,now,end));heapq.heappush(busy,(end,sequence,source))
            deadlines=[item[0] for item in busy]+[at for at in ready_at.values() if at>now]
            if deadlines:now=min(deadlines)
            else:self.assertFalse(queue or busy)
        self.assertEqual(len(trace),225)
        self.assertEqual(len({(s,k) for s,k,a,b in trace}),225)
        for source in self.sources:
            self.assertEqual([key for s,key,a,b in trace if s==source],
                [(r,w) for r in range(9) for w in [1,7,15,30,45]])
        self.assertTrue(any(trace[i+2][2]<max(trace[i][3],trace[i+1][3]) for i in range(0,225,5)))

    def test_denied_airline_leaves_rotation_and_releases_its_agent(self):
        queue=CarrierRotation([{s:(r,s) for s in self.sources} for r in range(2)])
        queue.take(set(self.sources));queue.take(set(self.sources))
        self.assertEqual(queue.remove('airindia'),[(1,'airindia')])
        queue.complete('airindia')
        self.assertEqual(queue.take(set(self.sources)),('indigo',(0,'indigo')))

    def test_cooling_earliest_cohort_does_not_hide_ready_airlines(self):
        queue=CarrierRotation([{'express':'slow-date-1'},
            {'akasa':'akasa-date-2','express':'slow-date-2','spicejet':'spice-date-2'}])
        self.assertEqual(queue.take({'akasa','spicejet'}),('akasa','akasa-date-2'))
        self.assertEqual(queue.take({'akasa','spicejet'}),('spicejet','spice-date-2'))
        self.assertIsNone(queue.take({'akasa','spicejet'}))
        queue.complete('akasa');queue.complete('spicejet')
        self.assertEqual(queue.take({'express'}),('express','slow-date-1'))
