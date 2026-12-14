/** The database a profile keeps its apps' picks in, beside its peer database, deleted with it (`deleteProfile`). */
export const linkedFilesDatabase = (profileDatabase: string) => `${profileDatabase}-files`;
