import { parseIgmProject } from '@kmxcnc/igm';
import project from '../../../../doc/samples/undercut-demo.igm.json?raw';

/** Reopen the same editable sample shipped on disk, without retaining edits. */
export function createUndercutDemo() {
  return parseIgmProject(project);
}
