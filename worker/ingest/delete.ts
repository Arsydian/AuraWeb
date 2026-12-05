/**
 * Deleting a book or podcast show for good: its files in R2, then its
 * catalog rows.
 *
 * Only files that belong to the item are removed (the same rule the scanner
 * uses), so deleting a book whose folder also holds another book's subfolder
 * leaves that other book alone. Listening progress and stats are kept: they
 * hang off the folder-derived item id, so uploading the same folder again
 * brings them back.
 */
import type { Env } from "../env";
import { listItemFolder, removeItemAndCover } from "./scan-folder";

/**
 * Delete an item and its files.
 * @returns false when there is no such item
 */
export async function deleteItemWithFiles(env: Env, itemId: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT folder FROM items WHERE id = ?").bind(itemId).first<{ folder: string }>();
  if (!row) return false;

  const objects = await listItemFolder(env.LIBRARY, row.folder);
  const keys = objects.map((o) => o.key);
  // R2 deletes at most 1000 keys per call.
  for (let i = 0; i < keys.length; i += 1000) await env.LIBRARY.delete(keys.slice(i, i + 1000));

  await removeItemAndCover(env, itemId);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM ingest_folders WHERE folder = ?").bind(row.folder),
    env.DB.prepare("DELETE FROM item_edits WHERE item_id = ?").bind(itemId),
  ]);
  console.log(JSON.stringify({ event: "item_deleted", itemId, folder: row.folder, files: keys.length }));
  return true;
}
