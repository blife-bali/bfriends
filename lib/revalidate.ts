import { revalidatePath } from 'next/cache';

/**
 * Public pages are cached (ISR). After an admin change to CMS data, drop the
 * cached pages so visitors see it on their next request.
 *
 * Outside a request (build, scripts) or during a render there is nothing to
 * revalidate, and Next.js throws; that is ignored.
 */
export function revalidateSite(): void {
  try {
    revalidatePath('/', 'layout');
  } catch {
    // Not in a route handler or server action.
  }
}
