-- One open exception per account-level problem.
-- Missing assignment / zero split / unknown account are properties of the MID, so the month
-- is not part of the key: the exception keeps the latest held amount instead of duplicating.

drop index if exists exceptions_open_uniq;

create unique index if not exists exceptions_open_uniq
  on exceptions (type, coalesce(processor,''), coalesce(mid,''))
  where status = 'open';
