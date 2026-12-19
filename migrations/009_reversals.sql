-- Each held reversal is its own queue entry, and money totals stop treating signed amounts as owed.

drop index if exists exceptions_open_uniq;
create unique index if not exists exceptions_open_uniq
  on exceptions (type, coalesce(processor,''), coalesce(mid,''))
  where status = 'open' and type <> 'UNREFERENCED_ADJUSTMENT';
create unique index if not exists exceptions_open_adjustment_uniq
  on exceptions (coalesce(import_row_id::text, ''))
  where status = 'open' and type = 'UNREFERENCED_ADJUSTMENT';
