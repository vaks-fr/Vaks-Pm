/* Pièces jointes du détail de tâche (onglet Activité), extrait de TaskDetail.tsx.
   L'état (liste, upload en cours, aperçu ouvert) reste porté par le panneau via
   `useTaskAttachments` : chargé à l'ouverture de la tâche et conservé quand on
   change d'onglet, comme avant. */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useFormat } from '../../lib/format';
import { DEMO } from '../../demo/config';
import {
  apiDeleteAttachment,
  apiDownloadAttachment,
  apiFetchAttachmentBlob,
  apiListAttachments,
  apiUploadAttachment,
  type AttachmentDto,
} from '../api';
import { currentUser, userById } from '../data';
import { Icon } from '../primitives';
import { DocumentViewerModal, isViewableDoc } from '../projects/DocumentViewerModal';
import { fmtBytes, type ToastInput } from './helpers';

export function useTaskAttachments(taskId: string, pushToast: (t: ToastInput) => void) {
  const { t } = useTranslation('tasks');
  const [attachments, setAttachments] = useState<AttachmentDto[]>([]);
  const [attView, setAttView] = useState<AttachmentDto | null>(null);
  const [uploading, setUploading] = useState(false);

  // Charge les pièces jointes quand le panneau ouvre une tâche.
  useEffect(() => {
    let cancelled = false;
    apiListAttachments(taskId)
      .then((rows) => { if (!cancelled) setAttachments(rows); })
      .catch(() => { if (!cancelled) setAttachments([]); });
    return () => { cancelled = true; };
  }, [taskId]);

  async function handleUpload(files: FileList | File[]) {
    const arr = Array.from(files);
    if (!arr.length) return;
    setUploading(true);
    try {
      for (const f of arr) {
        try {
          const att = await apiUploadAttachment(taskId, f);
          setAttachments((prev) => [att, ...prev]);
        } catch (e) {
          pushToast({ actor: userById[currentUser], text: t('detail.uploadFailed', { message: (e as Error).message }), warn: true });
        }
      }
    } finally {
      setUploading(false);
    }
  }

  async function handleDeleteAttachment(id: string) {
    const snapshot = attachments;
    setAttachments((prev) => prev.filter((a) => a.id !== id));
    try {
      await apiDeleteAttachment(id);
    } catch (e) {
      setAttachments(snapshot);
      pushToast({ actor: userById[currentUser], text: t('detail.deleteFailed', { message: (e as Error).message }), warn: true });
    }
  }

  return { attachments, attView, setAttView, uploading, handleUpload, handleDeleteAttachment };
}

export function AttachmentsSection({ state }: { state: ReturnType<typeof useTaskAttachments> }) {
  const { attachments, attView, setAttView, uploading, handleUpload, handleDeleteAttachment } = state;
  const { t } = useTranslation('tasks');
  const fmtDate = useFormat();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [dragOver, setDragOver] = useState(false);
  return (
    <div className="td-section">
      <div className="row gap2" style={{ alignItems: 'baseline', marginBottom: 10 }}>
        <div className="td-stitle">
          {t('detail.attachmentsTitle')} <span className="td-stcount">{attachments.length}</span>
        </div>
        <span className="grow" />
        <button
          className="btn btn-ghost"
          disabled={uploading}
          onClick={() => fileInputRef.current?.click()}
        >
          {uploading ? t('detail.uploading') : t('detail.addFile')}
        </button>
      </div>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          if (e.target.files) handleUpload(e.target.files);
          e.target.value = '';
        }}
      />
      <div
        className={'td-dropzone' + (dragOver ? ' on' : '')}
        onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          if (e.dataTransfer.files?.length) handleUpload(e.dataTransfer.files);
        }}
      >
        {t('detail.dropFiles')} <b>{t('detail.addFileBold')}</b> {t('detail.maxSize')}
      </div>
      {DEMO && (
        <div
          style={{
            marginTop: 8, fontSize: 12, lineHeight: 1.5,
            color: 'var(--warn, #92610a)', background: 'var(--warn-soft, #fdf1d6)',
            border: '1px solid var(--warn-line, #f0d38a)', borderRadius: 8, padding: '7px 10px',
          }}
        >
          Démo : l’upload de fichiers est désactivé (aucun stockage). Dans le produit réel, vos pièces
          jointes sont stockées de façon sécurisée.
        </div>
      )}
      {attachments.length > 0 && (
        <div className="td-attachments">
          {attachments.map((a) => (
            <div className="td-att" key={a.id}>
              <Icon name={isViewableDoc(a) ? 'eye' : 'paperclip'} size={16} />
              <button
                className="td-att-name grow truncate"
                onClick={() => (isViewableDoc(a) ? setAttView(a) : apiDownloadAttachment(a))}
                title={
                  isViewableDoc(a)
                    ? t('deliverables.preview', { defaultValue: 'Preview' })
                    : t('detail.downloadFile', { filename: a.filename })
                }
              >
                {a.filename}
              </button>
              <span className="mono td-att-size">{fmtBytes(a.sizeBytes)}</span>
              <span className="td-att-meta truncate">
                {a.uploader.name} · {fmtDate.dateShort(a.createdAt)}
              </span>
              {(a.uploader.id === currentUser) && (
                <button
                  className="icon-btn td-att-del"
                  title={t('detail.removeAttachment')}
                  onClick={() => handleDeleteAttachment(a.id)}
                >
                  <Icon name="x" size={14} />
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {attView && (
        <DocumentViewerModal
          target={attView}
          fetchBlob={() => apiFetchAttachmentBlob(attView.id, attView.filename)}
          onClose={() => setAttView(null)}
          onDownload={() => apiDownloadAttachment(attView)}
        />
      )}
    </div>
  );
}
