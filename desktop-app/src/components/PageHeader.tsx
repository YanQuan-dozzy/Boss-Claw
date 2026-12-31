import type { ReactNode } from 'react';

interface PageHeaderProps {
  icon: ReactNode;
  title: string;
  children?: ReactNode;
}

export default function PageHeader({ icon, title, children }: PageHeaderProps) {
  return (
    <header className="page-head">
      <h1 className="page-title">
        <span className="page-title-icon" aria-hidden="true">{icon}</span>
        {title}
      </h1>
      {children && <div className="page-head-extra">{children}</div>}
    </header>
  );
}
