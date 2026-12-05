import { Link, useLocation } from 'react-router-dom';
import { LogOut, Moon, Scissors, Settings, Sun, User as UserIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/context/AuthContext';
import { useTheme } from '@/context/ThemeContext';
import { cn } from '@/lib/utils';

export function Header() {
  const location = useLocation();
  const { user, signOut } = useAuth();
  const { theme, toggleTheme } = useTheme();

  const navItems = [
    { label: 'Projects', to: '/projects' },
    { label: 'Settings', to: '/settings' },
  ];

  return (
    <header className="sticky top-0 z-40 border-b bg-background">
      <div className="mx-auto flex h-14 max-w-5xl items-center justify-between px-4 sm:px-6">
        <div className="flex items-center gap-6">
          <Link to="/" className="flex items-center gap-2 font-semibold tracking-tight text-sm">
            <span className="flex h-7 w-7 items-center justify-center rounded-md border bg-primary text-primary-foreground">
              <Scissors className="h-3.5 w-3.5" />
            </span>
            <span>Clip Studio</span>
          </Link>

          <nav className="flex items-center gap-1" aria-label="Primary navigation">
            {navItems.map((item) => {
              const active = location.pathname === item.to || location.pathname.startsWith(`${item.to}/`);
              return (
                <Link
                  key={item.to}
                  to={item.to}
                  className={cn(
                    'rounded-md px-2.5 py-1.5 text-sm transition-colors',
                    active
                      ? 'bg-secondary font-medium text-foreground'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {item.label}
                </Link>
              );
            })}
          </nav>
        </div>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={toggleTheme}
            aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
            title={theme === 'dark' ? 'Light mode' : 'Dark mode'}
          >
            {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
          </Button>

          {user ? (
            <div className="flex items-center gap-2">
              <Link
                to="/settings"
                className="hidden items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground sm:flex"
                title={user.email || 'Account'}
              >
                <UserIcon className="h-3.5 w-3.5" />
                <span className="max-w-[160px] truncate">{user.email}</span>
              </Link>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void signOut()}
                title="Sign out"
              >
                <LogOut className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Sign out</span>
              </Button>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <Link to="/settings">
                <Button variant="ghost" size="icon" aria-label="Settings">
                  <Settings className="h-4 w-4" />
                </Button>
              </Link>
              <Link to="/auth">
                <Button size="sm">Sign in</Button>
              </Link>
            </div>
          )}
        </div>
      </div>
    </header>
  );
}
