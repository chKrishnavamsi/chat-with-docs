/**
 * For requests that can finish out of order. Call it when one starts; what it returns says, when
 * the response arrives, whether no newer request has started since.
 */
export function latestOnly(): () => () => boolean {
  let newest = 0;
  return () => {
    const mine = ++newest;
    return () => mine === newest;
  };
}
