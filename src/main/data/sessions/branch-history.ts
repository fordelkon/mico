/** One session-id parameter. Ancestors contribute only their prefix at each fork. */
const lineage = `WITH RECURSIVE lineage(session_id, branch_id, last_seq) AS (
  SELECT id, active_branch_id, 9223372036854775807 FROM sessions WHERE id = ?
  UNION
  SELECT l.session_id, b.parent_branch_id, MIN(l.last_seq, n.session_sequence)
  FROM lineage l
  JOIN session_branches b ON b.session_id = l.session_id AND b.id = l.branch_id
  JOIN session_nodes n ON n.session_id = b.session_id AND n.id = b.fork_node_id
  WHERE b.parent_branch_id IS NOT NULL
)`

const visibleRuns = `${lineage}
  SELECT r.id FROM lineage l JOIN runs r
  ON r.session_id = l.session_id AND r.branch_id = l.branch_id AND r.started_seq <= l.last_seq`

const visibleNodes = `${lineage}
  SELECT n.id FROM lineage l JOIN session_nodes n
  ON n.session_id = l.session_id AND n.branch_id = l.branch_id AND n.session_sequence <= l.last_seq`

const visibleCheckpoints = `${lineage}
  SELECT c.id FROM lineage l JOIN context_checkpoints c
  ON c.session_id = l.session_id AND c.branch_id = l.branch_id AND c.session_sequence <= l.last_seq`

export { visibleRuns, visibleNodes, visibleCheckpoints }
