import { useEffect, useState } from 'react';

interface MatchSummary {
  id: string;
  title: string;
  teamA: string;
  teamB: string;
  status: string;
}

export default function App() {
  const [matches, setMatches] = useState<MatchSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    fetch('/api/matches')
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as { matches: MatchSummary[] };
      })
      .then((data) => {
        if (active) setMatches(data.matches);
      })
      .catch((err: unknown) => {
        if (active) setError(err instanceof Error ? err.message : 'Failed to load matches');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  return (
    <main className="container">
      <header className="header">
        <h1>Krikbuzz Live</h1>
        <span className="badge">Real-time Match Centre</span>
      </header>

      <section aria-labelledby="matches-heading" className="card">
        <h2 id="matches-heading">Live Matches</h2>
        {loading && <p role="status">Loading matches…</p>}
        {error && (
          <p role="alert" className="error">
            Unable to load matches: {error}
          </p>
        )}
        {!loading && !error && matches.length === 0 && <p>No matches available.</p>}
        {!loading && !error && matches.length > 0 && (
          <ul className="match-list">
            {matches.map((m) => (
              <li key={m.id} className="match-item">
                <strong>{m.title}</strong>
                <span>
                  {m.teamA} vs {m.teamB} · {m.status.toUpperCase()}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
