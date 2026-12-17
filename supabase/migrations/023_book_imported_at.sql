-- ============================================================
-- 023: books.imported_at — mark books created by Word (.docx) import
--
-- Lets the daily platform snapshot (app/api/cron/platform-snapshot) report
-- "words written in Hot Cocoa" apart from words that arrived in an imported
-- manuscript. Set by lib/import/docx.ts; null for books started in the app.
-- Backups carry it, so restoring an imported book keeps the mark.
-- ============================================================

alter table books add column if not exists imported_at timestamptz;

-- Backfill: an import inserts every chapter in the same moment it creates the
-- book, while a book started in the app begins with one or two. Five or more
-- chapters created within a minute of the book (not counting the hidden Book
-- Info chapter) is an import. Idempotent.
update books b
   set imported_at = b.created_at
 where b.imported_at is null
   and (
     select count(*)
       from chapters c
      where c.book_id = b.id
        and c.id is distinct from b.info_chapter_id
        and abs(extract(epoch from (c.created_at - b.created_at))) < 60
   ) >= 5;
