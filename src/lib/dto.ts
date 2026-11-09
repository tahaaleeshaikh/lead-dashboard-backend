/** Maps a lean Mongo document to an API object: _id -> id, hides userId and __v. */
export function dto<T extends { _id: unknown }>(doc: T): Omit<T, '_id' | 'userId' | '__v'> & { id: string } {
  const { _id, ...rest } = doc as Record<string, unknown>;
  delete rest.userId;
  delete rest.__v;
  return { id: String(_id), ...rest } as never;
}
