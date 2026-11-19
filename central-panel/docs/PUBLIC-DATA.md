# Public-data evidence, 19 November 2026

The requested backtest needs actual daily observation timestamps and a monthly
official average-fare reference for a comparable period and route basket.

Checked primary sources:

- [Rajya Sabha report 353, Issue of Fixing of Airfares, August 2023](https://sansad.in/getFile/rsnew/Committee_site/Committee_File/ReportFile/20/173/353_2023_8_12.pdf?source=rajyasabha).
  Paragraph 112 and the chart on printed page 29 contain sector fare comparisons
  for January 2019 and January 2023. Those periods do not overlap the local
  October/November 2026 observations. Chart estimates are not imported as exact
  monthly observations.
- [Rajya Sabha answer AU342](https://sansad.in/getFile/annex/260/AU342.pdf?source=pqars).
  Explains that DGCA monitoring uses routes selected on a variable basis rather
  than providing the requested five-year compiled average-fare series.
- [PIB, DGCA airfare monitoring, 28 March 2022](https://www.pib.gov.in/PressReleasePage.aspx?PRID=1810467&lang=2&reg=48).
  Describes monthly monitoring, but is not a route/month numeric fare dataset.
- [DGCA domestic traffic report, September 2026](https://public-prd-dgca.s3.ap-south-1.amazonaws.com/InventoryList/dataReports/aviationDataStatistics/airTransport/domestic/airTraffic/traffic%20Data%20Sep%2026.pdf).
  Passenger/seat-factor data is useful context for a basket, but cannot substitute
  for an average-fare benchmark.

This research does not prove that no usable public reference exists. A matching
October/November 2026 official route/month fare table has not yet been obtained.
It remains an explicit acceptance gap. Third-party prototype dashboards and
synthetic example figures are not used as evidence or official references.

The current local imports contain five distinct collection days. Thirty travel
dates or thirty duplicated rows do not meet a thirty-collection-day backtest.
The implemented audit reports these gaps and cannot pass until genuine daily
history and a matching official benchmark are present.
