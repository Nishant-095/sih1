# Normalization and APIx methodology

## Observation unit

A quote is one source's verified displayed fare for an exact airport pair,
flight itinerary, travel date, collection time, cabin and one adult in INR.
Collection day is computed in Asia/Kolkata. Lead time is calculated from the
actual observation timestamp, not the run's originally requested offset.

The normalization pipeline rejects route/date mismatch, non-INR prices, missing
flight identity, non-positive/non-finite totals, naive or future collection
timestamps, and inconsistent base-plus-included-tax totals. An unknown fee is
null, never zero. UDF is retained separately when explicitly itemized; it remains
included in the original tax/fee aggregate. Additional WFE/convenience fees and
full totals are stored separately from displayed starting fares. Raw source fare
fields and original components are retained for inspection.

Stable fingerprints deduplicate identical source/route/flight/cabin/time/price
observations, including reimports. Observations at different collection times
remain distinct. Verified no-flight results contain no quote. Collection errors,
denials and missing responses cannot imply cancellation or sold-out inventory.

## Quality

Accepted quotes with identical route/window/day/cabin are assessed in groups of
at least five. Log fares more than 4.5 scaled median absolute deviations from
their group median are flagged as outliers. No outlier flag is produced when
MAD is zero. This conservative flag retains the raw quote and excludes it from
the analytical sample; it is not evidence that an airline price is incorrect.

## Price index

An explicit fixed base period, versioned route weights and windows define a
basket. Bootstrap weights are equal configurable research weights and are not
claimed to be official PSD/DGCA weights. Passenger-share weights can replace them
in a new version when an authoritative route-level dataset is supplied.

For each source × route × booking-window cell, accepted verified Economy quotes
are aggregated with a geometric mean. The current cell price is divided by that
same source's base-period geometric mean. Only matched sources contribute;
changing source composition cannot be compared to a pooled base from other
sources. Matched source relatives combine with an unweighted geometric mean
inside each route/window. Windows have equal shares within each fixed route
weight. Route/window relatives are combined arithmetically, renormalizing only
over observed weights. Weighted coverage accompanies every point. Publication
is withheld below the configured threshold. This is an experimental matched
fixed-weight index, not an official CPI release.

No prices are carried forward or imputed. Gaps return `value: null`. Weekly
(Monday-start) and monthly series average publishable daily values, with the
number of published and requested days disclosed.

Heatmaps and lead-time curves use historical pooled geometric mean fares.
Route elasticity is the descriptive OLS slope of log fare against log days
before travel. It is not a causal estimate; collection dates, flights, source
mix and cabin coverage can differ. Other cabins remain in the data but are
excluded from the Economy index. A generic `Displayed starting fare` label is
also excluded from cabin-specific comparisons: a search may combine multiple
fare products, so that label does not establish an Economy cabin.
IndiGo's response `FareClass` and the displayed Economy/Business page labels
can jointly prove the cabin for a saved generic fare. The historical
`repair_indigo_cabins` command uses both saved artifacts and their recorded
hashes; it defaults to a read-only report and requires `--apply` to update a
quote. Older compact rows without cabin cards can also be resolved when their
exact journey, flight, starting price and product match an unambiguous explicit
response `FareClass`. A conflicting page cabin label is never overridden.
Missing or conflicting evidence stays generic and excluded. Confirmed
Business quotes remain separate from the Economy index.

## Backtest

The audit requires 30 actual observed collection days, not 30 travel dates or
30 duplicated rows. It reports all missing dates. Monthly route quote means are
compared against provenance-bearing official monthly average-fare references.
Absolute percentage errors are averaged across comparable matched references.
Differences in sampling window, cabin and fare treatment must be assessed before
interpreting error as index accuracy. A traffic/seat-factor dataset or overall
transport CPI cannot act as an airfare reference. A missing reference produces
an incomplete audit, not a fabricated benchmark or a passing status.
