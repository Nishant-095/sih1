"""Paired airline rotation and legacy policies for saved dispatch audits."""
import random
from collections import deque

AIRLINE_ROTATION = ('akasa', 'airindia', 'indigo', 'express', 'spicejet')
PAIRED_AIRLINE_ROTATION = ('airindia', 'spicejet', 'akasa', 'express', 'indigo')


class CarrierRotation:
    """Round-robin eligible airlines, preserving each airline's query order.

    Cooling or busy airlines never hide ready work in later route/date groups.
    The cursor advances after every assignment, so an eligible peer receives
    the next turn before the previous airline can repeat.
    """
    def __init__(self, cohorts, source_order=AIRLINE_ROTATION):
        self.pending = {}
        for cohort in cohorts:
            for source, task in cohort.items():
                self.pending.setdefault(source, deque()).append(task)
        self.order = list(dict.fromkeys([*source_order, *self.pending]))
        self.cursor = 0
        self.inflight = set()

    def __bool__(self):
        return bool(self.inflight or any(self.pending.values()))

    def remove(self, source):
        return list(self.pending.pop(source, []))

    def complete(self, source):
        self.inflight.discard(source)

    def ensure_front(self, source, task):
        """Reinsert one delayed access check without duplicating a turn."""
        if source in self.inflight:
            return
        queue = self.pending.setdefault(source, deque())
        if source not in self.order:
            self.order.append(source)
        try:
            queue.remove(task)
        except ValueError:
            pass
        queue.appendleft(task)

    def enqueue(self, source, task):
        queue = self.pending.setdefault(source, deque())
        if task not in queue:
            queue.append(task)
        if source not in self.order:
            self.order.append(source)

    def take_followups(self, source, eligible):
        """Add pending queries to an already assigned airline turn exactly once."""
        if source not in self.inflight:
            return []
        eligible = set(eligible)
        pending = self.pending.get(source, deque())
        selected = [task for task in pending if task in eligible]
        self.pending[source] = deque(task for task in pending if task not in eligible)
        return selected

    def take(self, ready):
        for offset in range(len(self.order)):
            index = (self.cursor + offset) % len(self.order)
            source = self.order[index]
            if source in ready and source not in self.inflight and self.pending.get(source):
                self.cursor = (index + 1) % len(self.order)
                self.inflight.add(source)
                return source, self.pending[source].popleft()
        return None


class CarrierPairs(CarrierRotation):
    """Assign a pair together, then wait for both searches to finish.

    Only ready airlines enter a new pair. A paused or cooling airline cannot
    reserve an idle agent; each airline keeps its own route/date order.
    """
    def __init__(self, cohorts, wave_size=2, source_order=PAIRED_AIRLINE_ROTATION):
        if wave_size not in (1, 2):
            raise ValueError('Airline pairs require one or two agents.')
        super().__init__(cohorts, source_order)
        self.wave_size = wave_size
        self.wave = deque()
        self.pair_number = 0

    def remove(self, source):
        self.wave = deque(s for s in self.wave if s != source)
        return super().remove(source)

    def take(self, ready):
        if not self.wave:
            if self.inflight:
                return None
            for offset in range(len(self.order)):
                index = (self.cursor + offset) % len(self.order)
                source = self.order[index]
                if source in ready and self.pending.get(source):
                    self.wave.append(source)
                    if len(self.wave) == self.wave_size:
                        break
            if self.wave:
                self.cursor = (self.order.index(self.wave[-1]) + 1) % len(self.order)
                self.pair_number += 1
        for source in self.wave:
            if source in ready:
                self.wave.remove(source)
                self.inflight.add(source)
                return source, self.pending[source].popleft()
        return None


class CarrierTurns:
    def __init__(self, groups, seed):
        self.random = random.Random(str(seed))
        self.pending = {}
        for source, tasks in groups.items():
            order = list(tasks)
            self.random.shuffle(order)
            if order:
                self.pending[source] = deque(order)
        self.round = []
        self.inflight = set()
        self.last_source = None

    def __bool__(self):
        return any(self.pending.values())

    def remove(self, source):
        tasks = list(self.pending.pop(source, []))
        self.round = [s for s in self.round if s != source]
        return tasks

    def complete(self, source):
        self.inflight.discard(source)

    def take(self, ready):
        self.round = [s for s in self.round if self.pending.get(s)]
        if not self.round:
            self.round = [s for s, tasks in self.pending.items() if tasks]
            self.random.shuffle(self.round)
            if len(self.round) > 1 and self.round[0] == self.last_source:
                index = self.random.randrange(1, len(self.round))
                self.round[0], self.round[index] = self.round[index], self.round[0]
        # Do not start a second turn for a fast airline while another airline
        # still owes its turn. A cooldown waits here, outside browser workers.
        for source in self.round:
            if source in ready and source not in self.inflight:
                self.round.remove(source)
                self.inflight.add(source)
                self.last_source = source
                return source, self.pending[source].popleft()
        return None


class CarrierWaves:
    """Finish each route/date in bounded airline waves before moving on.

    A wave is consumed on completion, not assignment. A fast airline cannot
    bring the next wave (or the next route/date) forward while its peer runs.
    """
    def __init__(self, cohorts, wave_size=2):
        if wave_size not in (1, 2):
            raise ValueError('Airline waves require one or two agents.')
        self.cohorts = deque(dict(cohort) for cohort in cohorts if cohort)
        self.wave_size = wave_size
        self.wave = {}
        self.inflight = set()

    def __bool__(self):
        return bool(self.wave or self.inflight or any(self.cohorts))

    def remove(self, source):
        pending = []
        if source in self.wave:
            pending.append(self.wave.pop(source))
        for cohort in self.cohorts:
            if source in cohort:
                pending.append(cohort.pop(source))
        return pending

    def complete(self, source):
        self.inflight.discard(source)

    def take(self, ready):
        if not self.wave:
            if self.inflight:
                return None
            while self.cohorts and not self.cohorts[0]:
                self.cohorts.popleft()
            if not self.cohorts:
                return None
            cohort = self.cohorts[0]
            for source in list(cohort)[:self.wave_size]:
                self.wave[source] = cohort.pop(source)
        for source in list(self.wave):
            if source in ready:
                task = self.wave.pop(source)
                self.inflight.add(source)
                return source, task
        return None
