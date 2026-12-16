/** A condition on `post`, a comment_posts row: it still stands, since nothing refused it and Check style passed it or has yet to judge it. */
export const ACTIVE_POST = `post.refused IS NULL AND NOT EXISTS (SELECT 1 FROM comment_post_styles judged WHERE judged.id = post.id AND judged.verdict <> 'passes')`;
