/** The longest wait that `setTimeout` takes. With more, it does not wait at all. */
const LONGEST = 2 ** 31 - 1;

/** Does something after some milliseconds, unless what it gives is called before. */
export function after(wait: number, action: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const go = (left: number) => {
    const isLast = left <= LONGEST;
    timer = setTimeout(() => (isLast ? action() : go(left - LONGEST)), isLast ? left : LONGEST);
  };
  if (wait !== Number.POSITIVE_INFINITY) {
    go(wait);
  }
  return () => clearTimeout(timer);
}
