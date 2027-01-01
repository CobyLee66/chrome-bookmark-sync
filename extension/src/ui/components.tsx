import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { copyText, getErrorMessage } from './utils';

export type BadgeTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

export function Badge(props: {
  tone?: BadgeTone;
  children: ReactNode;
  title?: string;
  className?: string;
}) {
  const { tone = 'neutral', children, title, className } = props;
  return (
    <span className={`badge badge-${tone}${className ? ' ' + className : ''}`} title={title}>
      {children}
    </span>
  );
}

function BannerIcon({ tone }: { tone: 'info' | 'success' | 'warning' | 'danger' }) {
  if (tone === 'success') {
    return (
      <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
        <circle cx="10" cy="10" r="8" stroke="currentColor" strokeWidth="1.6" />
        <path d="M6.5 10.2l2.3 2.3 4.7-5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (tone === 'info') {
    return (
      <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
        <circle cx="10" cy="10" r="8" stroke="currentColor" strokeWidth="1.6" />
        <path d="M10 9v5M10 6.2v.2" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path d="M10 2.8L18 16.5H2L10 2.8z" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
      <path d="M10 8v3.8M10 14.3v.2" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

export function Banner(props: {
  tone: 'info' | 'success' | 'warning' | 'danger';
  title?: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
  onClose?: () => void;
  className?: string;
}) {
  const { tone, title, children, actions, onClose, className } = props;
  return (
    <div
      className={`banner banner-${tone}${className ? ' ' + className : ''}`}
      role={tone === 'danger' ? 'alert' : 'status'}
    >
      <span className="banner-icon">
        <BannerIcon tone={tone} />
      </span>
      <div className="banner-content">
        {title ? <div className="banner-title">{title}</div> : null}
        {children ? <div className="banner-body">{children}</div> : null}
        {actions ? <div className="banner-actions">{actions}</div> : null}
      </div>
      {onClose ? (
        <button type="button" className="banner-close" aria-label="关闭提示" onClick={onClose}>
          ×
        </button>
      ) : null}
    </div>
  );
}

export function Spinner(props: { size?: 'sm' | 'md'; label?: string }) {
  const { size = 'md', label } = props;
  return (
    <span
      className={`spinner${size === 'sm' ? ' spinner-sm' : ''}`}
      role={label ? 'status' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    />
  );
}

export function EmptyState(props: {
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  icon?: ReactNode;
}) {
  const { title, description, action, icon } = props;
  return (
    <div className="empty-state">
      {icon ? <div className="empty-icon">{icon}</div> : null}
      <div className="empty-title">{title}</div>
      {description ? <div className="empty-desc">{description}</div> : null}
      {action ? <div className="empty-actions">{action}</div> : null}
    </div>
  );
}

export function SectionCard(props: {
  id?: string;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const { id, title, description, actions, children, className } = props;
  return (
    <section id={id} className={`card section-card${className ? ' ' + className : ''}`}>
      <div className="section-card-header">
        <div>
          <h2 className="section-card-title">{title}</h2>
          {description ? <p className="section-card-desc">{description}</p> : null}
        </div>
        {actions ? <div className="btn-group">{actions}</div> : null}
      </div>
      <div className="section-card-body">{children}</div>
    </section>
  );
}

export function Field(props: {
  label: string;
  htmlFor?: string;
  hint?: ReactNode;
  error?: string;
  required?: boolean;
  children: ReactNode;
}) {
  const { label, htmlFor, hint, error, required, children } = props;
  return (
    <div className="field">
      {htmlFor ? (
        <label className="field-label" htmlFor={htmlFor}>
          {label}
          {required ? <span className="field-required">*</span> : null}
        </label>
      ) : (
        <div className="field-label">
          {label}
          {required ? <span className="field-required">*</span> : null}
        </div>
      )}
      {children}
      {hint ? <div className="field-hint">{hint}</div> : null}
      {error ? (
        <div className="field-error" role="alert">
          {error}
        </div>
      ) : null}
    </div>
  );
}

export function CopyButton(props: { text: string; label?: string; size?: 'sm' | 'md'; className?: string }) {
  const { text, label = '复制', size = 'sm', className } = props;
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const onCopy = async () => {
    try {
      await copyText(text);
      setFailed(false);
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1600);
    } catch (e) {
      setFailed(true);
      setCopied(false);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setFailed(false), 2200);
      console.warn(getErrorMessage(e));
    }
  };

  return (
    <button
      type="button"
      className={`btn btn-secondary ${size === 'sm' ? 'btn-sm' : ''}${className ? ' ' + className : ''}`}
      onClick={onCopy}
      title={`复制：${text}`}
    >
      {copied ? '已复制 ✓' : failed ? '复制失败' : label}
    </button>
  );
}

export function CommandBlock(props: { command: string }) {
  const { command } = props;
  return (
    <div className="command-block">
      <code>{command}</code>
      <CopyButton text={command} />
    </div>
  );
}
