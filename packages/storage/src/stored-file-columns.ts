/**
 * Every database column that names a stored file, as `<table>.<column>`.
 *
 * The worker's nightly `storage:sweep_unnamed_files` deletes a file that no
 * column on this list names, one day after its upload. A column that is missing
 * here therefore loses its files. `uploadFile` asks for the column that will
 * hold the key, so an upload into a column that is not declared does not
 * compile, and the nightly run does not compile until it reads the new one.
 */
export const STORED_FILE_COLUMNS = [
  "persons.avatar_ref",
  "persons.avatar_display_ref",
  "profile_import_sources.ref",
  "profile_import_sources.thumbnail_ref",
  "organization_import_sources.ref",
] as const;

export type StoredFileColumn = (typeof STORED_FILE_COLUMNS)[number];
