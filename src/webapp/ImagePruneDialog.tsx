import type { ReactElement } from 'react';
import { useState } from 'react';
import { ActionDialog, Check } from './Dialog';
import { formatBytes } from './format';

/**
 * The step between clicking Reclaim space and pruning.
 *
 * Unlike every other dialog in the panel it cannot name what it will act on:
 * a prune is defined by what it finds, not by a row that was pressed. So the
 * thing it names is the difference between the two prunes on offer, which is
 * the only decision an operator actually makes here.
 *
 * The narrow one removes untagged layers, which nothing could deploy from —
 * on a boat that runs the same handful of images for a season, it is the whole
 * of what redeploys leave behind. The wide one also removes tagged images no
 * container holds, and that set includes the previous tag of anything just
 * updated: the image a rollback would have used. The checkbox is off by
 * default for the reason `removeVolumes` is.
 */
export function ImagePruneDialog({
  reclaimable,
  busy,
  onCancel,
  onConfirm,
}: {
  /** What Docker says is reclaimable, when /df has answered. */
  reclaimable?: number;
  busy: boolean;
  onCancel: () => void;
  onConfirm: (options: { all: boolean }) => void;
}): ReactElement {
  const [all, setAll] = useState(false);

  return (
    <ActionDialog
      title="Reclaim image space?"
      action={all ? 'Delete unused images' : 'Delete untagged layers'}
      busy={busy}
      onCancel={onCancel}
      onConfirm={() => onConfirm({ all })}
    >
      <p className="mb-3">
        Untagged layers left behind by earlier deploys are deleted. Nothing can be deployed from
        those, so nothing that runs today is affected.
      </p>
      <Check
        label="Also delete tagged images no container is using"
        checked={all}
        onChange={setAll}
      />
      {all ? (
        <p className="text-muted small mt-2 mb-0">
          That includes the previous tag of anything recently updated — the image a rollback would
          have used. Getting one back means pulling it again, which needs a working connection.
        </p>
      ) : null}
      {/* Docker's own figure, not a sum of the rows: see reclaimableImageBytes.
          Absent rather than guessed at when that read has not answered. */}
      <p className="text-muted small mt-3 mb-0">
        {reclaimable === undefined
          ? 'Docker has not reported how much is reclaimable.'
          : `Docker reports ${formatBytes(reclaimable)} reclaimable across all unused images.`}
      </p>
    </ActionDialog>
  );
}
