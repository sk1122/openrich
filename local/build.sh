#!/usr/bin/env bash
# Builds ~/.openrich/openalex.sqlite: OpenAlex authors who have an institution, with ORCID and works count.
# Reads the public OpenAlex snapshot (CC0) straight from S3 with DuckDB, only the columns it needs,
# so the full 50 GB snapshot is never downloaded or stored.
#
#   brew install duckdb      (or any DuckDB CLI >= 1.1)
#   local/build.sh           full build (tens of minutes; output 1-3 GB)
#   local/build.sh --sample  one small partition into openalex-sample.sqlite, to check it works
#
# Re-run monthly for fresh data. openrich uses the file as soon as it exists; OPENRICH_LOCAL=off ignores it.
set -euo pipefail

command -v duckdb >/dev/null || { echo "DuckDB not found. Install it: brew install duckdb" >&2; exit 1; }
command -v sqlite3 >/dev/null || { echo "sqlite3 not found." >&2; exit 1; }

HOME_DIR="${OPENRICH_HOME:-$HOME/.openrich}"
OUT="${OPENRICH_OPENALEX:-$HOME_DIR/openalex.sqlite}"
[ "${1:-}" = "--sample" ] && OUT="$HOME_DIR/openalex-sample.sqlite"   # never replaces the real file
TMP="$OUT.building"
mkdir -p "$(dirname "$OUT")"
rm -f "$TMP"

S3='s3://openalex/data/parquet'
AUTHORS="$S3/authors/**/*.parquet"
[ "${1:-}" = "--sample" ] && AUTHORS="$S3/authors/updated_date=2026-10-06/part_0003.parquet"
SINCE=$(( $(date +%Y) - 3 ))   # an affiliation counts if active in the last 3 years

echo "building $OUT from $AUTHORS"
env -u AI_AGENT -u CLAUDECODE duckdb <<SQL
.bail on
INSTALL httpfs; LOAD httpfs; INSTALL sqlite; LOAD sqlite;
SET preserve_insertion_order = false;
SET temp_directory = '$(dirname "$OUT")/duckdb-tmp';
ATTACH '$TMP' AS out (TYPE sqlite);

CREATE TABLE out.institutions AS
SELECT replace(id, 'https://openalex.org/', '') AS id, display_name AS name, homepage_url AS homepage
FROM read_parquet('$S3/institutions/**/*.parquet');

-- key must match localKey() in src/local/openalex.ts: first + last word, accents and non-letters removed.
CREATE TABLE out.authors AS
WITH a AS (
  SELECT
    replace(id, 'https://openalex.org/', '') AS id,
    display_name AS name,
    orcid,
    works_count AS works,
    list_distinct(list_concat(
      [replace(i.id, 'https://openalex.org/', '') FOR i IN coalesce(last_known_institutions, [])],
      [replace(af.institution.id, 'https://openalex.org/', '') FOR af IN coalesce(affiliations, []) IF list_max(af.years) >= $SINCE]
    )) AS insts,
    -- every Unicode space counts, like \s in JavaScript; empty pieces dropped like .filter(Boolean)
    [x FOR x IN regexp_split_to_array(display_name, '[(),\s\p{Zs}\x{FEFF}\x{2028}\x{2029}]+') IF x <> ''] AS w
  FROM read_parquet('$AUTHORS')
  WHERE works_count >= 2
), k AS (
  SELECT *,
    regexp_replace(lower(strip_accents(w[1])), '[^a-z]', '', 'g') AS f,
    regexp_replace(lower(strip_accents(w[-1])), '[^a-z]', '', 'g') AS l
  FROM a
  WHERE len(insts) > 0 AND len(w) >= 2
)
SELECT f || ' ' || l AS key, id, name, orcid, works, array_to_string(insts, '|') AS insts
FROM k WHERE f <> '' AND l <> '';
SQL

sqlite3 "$TMP" "CREATE INDEX authors_key ON authors(key); CREATE UNIQUE INDEX institutions_id ON institutions(id); VACUUM;"
rm -rf "$(dirname "$OUT")/duckdb-tmp"
mv "$TMP" "$OUT"
echo "done: $OUT ($(du -h "$OUT" | cut -f1)), $(sqlite3 "$OUT" 'SELECT count(*) FROM authors') authors"
