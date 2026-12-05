import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Film, Search, Trash2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { useAuth } from '@/context/AuthContext';
import { deleteProject, listProjects } from '@/lib/api';
import { formatDuration } from '@/lib/utils';
import type { ProjectItem } from '@/types/api';

export function ProjectsPage() {
  const { user, loading: authLoading } = useAuth();
  const [projects, setProjects] = useState<ProjectItem[]>([]);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!user) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const items = await listProjects();
      setProjects(items);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load projects.');
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    if (!authLoading) {
      void load();
    }
  }, [authLoading, load]);

  const handleDelete = async (project: ProjectItem) => {
    if (!window.confirm(`Delete "${project.title}" and all its generated clips?`)) return;
    setDeletingId(project.id);
    try {
      await deleteProject(project.id);
      setProjects((prev) => prev.filter((p) => p.id !== project.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete project.');
    } finally {
      setDeletingId(null);
    }
  };

  const filtered = projects.filter((p) =>
    p.title.toLowerCase().includes(query.trim().toLowerCase()),
  );

  if (!authLoading && !user) {
    return (
      <div className="mx-auto max-w-4xl px-4 py-12 sm:px-6">
        <Card>
          <CardContent className="flex items-center justify-between p-6">
            <div>
              <h1 className="text-base font-semibold">Projects</h1>
              <p className="text-xs text-muted-foreground">Sign in to view your video projects.</p>
            </div>
            <Link to="/auth">
              <Button size="sm">Sign in</Button>
            </Link>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-4xl px-4 py-8 sm:px-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Projects</h1>
          <p className="text-xs text-muted-foreground">All uploaded and imported videos.</p>
        </div>

        <div className="flex items-center gap-2">
          <div className="relative w-56">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter projects..."
              className="pl-8"
            />
          </div>
          <Link to="/">
            <Button size="sm">New Video</Button>
          </Link>
        </div>
      </div>

      {error && (
        <div className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error}
        </div>
      )}

      <div className="mt-5">
        {loading ? (
          <p className="text-xs text-muted-foreground">Loading projects...</p>
        ) : filtered.length === 0 ? (
          <Card>
            <CardContent className="p-6 text-center text-xs text-muted-foreground">
              {projects.length === 0 ? 'No projects yet.' : 'No projects match your filter.'}
            </CardContent>
          </Card>
        ) : (
          <div className="divide-y rounded-md border bg-card">
            {filtered.map((project) => (
              <div key={project.id} className="flex items-center justify-between gap-4 p-3.5">
                <Link to={`/projects/${project.id}`} className="flex min-w-0 flex-1 items-center gap-3">
                  <div className="h-12 w-20 shrink-0 overflow-hidden rounded border bg-muted">
                    {project.thumbnail_url ? (
                      <img
                        src={project.thumbnail_url}
                        alt={project.title}
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <div className="flex h-full w-full items-center justify-center">
                        <Film className="h-4 w-4 text-muted-foreground" />
                      </div>
                    )}
                  </div>
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">{project.title}</p>
                    <p className="text-xs text-muted-foreground">
                      {project.source_type === 'url' ? 'URL' : 'Upload'}
                      {project.duration_seconds ? ` · ${formatDuration(project.duration_seconds)}` : ''}
                      {typeof project.clip_count === 'number'
                        ? ` · ${project.clip_count} detected (${project.ready_clip_count || 0} rendered)`
                        : ''}
                    </p>
                  </div>
                </Link>

                <div className="flex items-center gap-2">
                  <Badge
                    variant={
                      project.status === 'ready'
                        ? 'success'
                        : project.status === 'failed'
                          ? 'destructive'
                          : 'secondary'
                    }
                  >
                    {project.status}
                  </Badge>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    disabled={deletingId === project.id}
                    onClick={() => void handleDelete(project)}
                    aria-label={`Delete ${project.title}`}
                  >
                    <Trash2 className="h-4 w-4 text-muted-foreground hover:text-destructive" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
