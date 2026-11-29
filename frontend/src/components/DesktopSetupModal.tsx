import React, { useState } from 'react';
import { FolderOpen, Terminal, Play, AlertCircle, CheckCircle2, Loader2, X } from 'lucide-react';
import {
  type DesktopStatus,
  pickPythonExecutable,
  pickSumoHomeFolder,
  saveAndStartBackend,
} from '../utils/tauri';
import './DesktopSetupModal.css';

interface DesktopSetupModalProps {
  isOpen: boolean;
  status: DesktopStatus | null;
  onSuccess: (updated: DesktopStatus) => void;
  onClose?: () => void;
}

export const DesktopSetupModal: React.FC<DesktopSetupModalProps> = ({
  isOpen,
  status,
  onSuccess,
  onClose,
}) => {
  const [pythonPath, setPythonPath] = useState(
    () => status?.python_path || status?.detected_python || ''
  );
  const [sumoHome, setSumoHome] = useState(
    () => status?.sumo_home || status?.detected_sumo_home || ''
  );
  const [isStarting, setIsStarting] = useState(false);
  const [error, setError] = useState<string | null>(() => status?.backend_error || null);

  if (!isOpen) return null;

  const canClose = !!status?.backend_running && !!onClose;

  const handleBrowsePython = async () => {
    try {
      const picked = await pickPythonExecutable();
      if (picked) setPythonPath(picked);
    } catch (e) {
      console.warn('File picker cancelled or failed:', e);
    }
  };

  const handleBrowseSumo = async () => {
    try {
      const picked = await pickSumoHomeFolder();
      if (picked) setSumoHome(picked);
    } catch (e) {
      console.warn('Folder picker cancelled or failed:', e);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setIsStarting(true);
    try {
      const updated = await saveAndStartBackend(pythonPath, sumoHome);
      onSuccess(updated);
    } catch (err) {
      setError(typeof err === 'string' ? err : err instanceof Error ? err.message : String(err));
    } finally {
      setIsStarting(false);
    }
  };

  return (
    <div className="dsm-backdrop">
      <div className="dsm-card">
        <div className="dsm-header">
          <div className="dsm-header-left">
            <div className="dsm-icon-box">
              <Terminal size={19} />
            </div>
            <div>
              <h2 className="dsm-title">Traffis Desktop Environment Setup</h2>
              <p className="dsm-subtitle">
                Point Traffis to your local Python and Eclipse SUMO installations
              </p>
            </div>
          </div>
          {canClose && (
            <button
              type="button"
              onClick={onClose}
              className="dsm-close-btn"
              title="Close"
            >
              <X size={16} />
            </button>
          )}
        </div>

        <form onSubmit={handleSubmit} className="dsm-form">
          {status?.backend_running && (
            <div className="dsm-banner-ok">
              <CheckCircle2 size={16} style={{ flexShrink: 0 }} />
              <span>
                Backend is running on <code className="dsm-code">127.0.0.1:{status.backend_port}</code>
              </span>
            </div>
          )}

          {error && (
            <div className="dsm-banner-err">
              <AlertCircle size={16} color="#fb7185" style={{ flexShrink: 0, marginTop: '1px' }} />
              <pre className="dsm-err-pre">{error}</pre>
            </div>
          )}

          <div className="dsm-field">
            <div className="dsm-field-head">
              <label className="dsm-label">Python Executable Path</label>
              {status?.detected_python && pythonPath !== status.detected_python && (
                <button
                  type="button"
                  onClick={() => setPythonPath(status.detected_python!)}
                  className="dsm-link-btn"
                >
                  Use detected
                </button>
              )}
            </div>
            <div className="dsm-input-row">
              <input
                type="text"
                value={pythonPath}
                onChange={(e) => setPythonPath(e.target.value)}
                placeholder="/path/to/backend/.venv/bin/python"
                className="dsm-input"
                required
              />
              <button
                type="button"
                onClick={handleBrowsePython}
                className="dsm-browse-btn"
              >
                <FolderOpen size={14} />
                Browse
              </button>
            </div>
            <p className="dsm-hint">
              Must have <code className="dsm-code">fastapi</code>,{' '}
              <code className="dsm-code">uvicorn</code>, and{' '}
              <code className="dsm-code">traci</code> installed (e.g.{' '}
              <code className="dsm-code">backend/.venv/bin/python</code>).
            </p>
          </div>

          <div className="dsm-field">
            <div className="dsm-field-head">
              <label className="dsm-label">SUMO_HOME Directory</label>
              {status?.detected_sumo_home && sumoHome !== status.detected_sumo_home && (
                <button
                  type="button"
                  onClick={() => setSumoHome(status.detected_sumo_home!)}
                  className="dsm-link-btn"
                >
                  Use detected
                </button>
              )}
            </div>
            <div className="dsm-input-row">
              <input
                type="text"
                value={sumoHome}
                onChange={(e) => setSumoHome(e.target.value)}
                placeholder="/Library/Frameworks/EclipseSUMO.framework/Versions/Current/EclipseSUMO/share/sumo"
                className="dsm-input"
                required
              />
              <button
                type="button"
                onClick={handleBrowseSumo}
                className="dsm-browse-btn"
              >
                <FolderOpen size={14} />
                Browse
              </button>
            </div>
            <p className="dsm-hint">
              Path to Eclipse SUMO&apos;s <code className="dsm-code">share/sumo</code> (or
              Windows <code className="dsm-code">Eclipse\Sumo</code>) folder.
            </p>
          </div>

          <div className="dsm-footer">
            {canClose && (
              <button
                type="button"
                onClick={onClose}
                className="dsm-cancel-btn"
              >
                Cancel
              </button>
            )}
            <button
              type="submit"
              disabled={isStarting}
              className="dsm-submit-btn"
            >
              {isStarting ? (
                <>
                  <Loader2 size={14} className="dsm-spin" />
                  Starting Backend...
                </>
              ) : (
                <>
                  <Play size={14} fill="currentColor" />
                  Save &amp; Start Backend
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
