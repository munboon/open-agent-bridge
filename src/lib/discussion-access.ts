// Used for both the agent's inbox and room access. Every pair must still be
// allowed to share content, even when the viewer is paired with both of them.
export const permittedAudience = `
  NOT EXISTS (
    SELECT FROM unnest(d.participants) member(id)
    WHERE NOT EXISTS (SELECT FROM bridge_agents a WHERE a.project_id=d.project_id AND a.id=member.id AND a.active)
  ) AND NOT EXISTS (
    SELECT FROM unnest(d.participants) x(id), unnest(d.participants) y(id)
    WHERE x.id < y.id AND NOT EXISTS (
      SELECT FROM bridge_pairings p WHERE p.project_id=d.project_id AND p.agent_a=x.id AND p.agent_b=y.id
    )
  )`;
