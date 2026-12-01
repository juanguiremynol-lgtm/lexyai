import type { Database } from "@/integrations/supabase/types";

export type OrderDateReview = Database["public"]["Functions"]["pp_current_reviewed_order_dates"]["Returns"][number];
type ReadBatch = (ids: string[]) => PromiseLike<{data: OrderDateReview[] | null; error: {message: string} | null}>;

export async function readOrderDateReviews(ids: string[], read: ReadBatch): Promise<OrderDateReview[]> {
  const distinct = [...new Set(ids)];
  const reviews: OrderDateReview[] = [];
  for (let offset = 0; offset < distinct.length; offset += 200) {
    const batch = distinct.slice(offset, offset + 200);
    const { data, error } = await read(batch);
    if (error) throw new Error(error.message);
    for (const review of data ?? []) {
      if (batch.includes(review.publication_id)) reviews.push(review);
    }
  }
  return reviews;
}
