import { useEffect, useRef, useState } from 'react';
import { sendUi } from '../../protocol';
import type { PublicSettings } from '../../storage/settings';
import { Badge, Banner, Field, SectionCard, Spinner } from '../components';
import { getErrorMessage } from '../utils';

interface PrefsForm {
  profileLabel: string;
  syncBar: boolean;
  syncOther: boolean;
  syncMobile: boolean;
  autoSync: boolean;
  autoPushDebounceSeconds: string;
  pullIntervalMinutes: string;
  conflictPolicy: 'manual' | 'newest-wins';
  strictNodeConflict: boolean;
  dedupeConcurrentUrl: boolean;
  reuseResolutions: boolean;
  largeDeleteConfirmThreshold: string;
}

function formFromSettings(s: PublicSettings): PrefsForm {
  return {
    profileLabel: s.profileLabel,
    syncBar: s.syncBar,
    syncOther: s.syncOther,
    syncMobile: s.syncMobile,
    autoSync: s.autoSync,
    autoPushDebounceSeconds: String(s.autoPushDebounceSeconds),
    pullIntervalMinutes: String(s.pullIntervalMinutes),
    conflictPolicy: s.conflictPolicy,
    strictNodeConflict: s.strictNodeConflict,
    dedupeConcurrentUrl: s.dedupeConcurrentUrl,
    reuseResolutions: s.reuseResolutions,
    largeDeleteConfirmThreshold: String(s.largeDeleteConfirmThreshold),
  };
}

export function PrefsSection(props: {
  settings: PublicSettings;
  onRefreshState: () => Promise<void>;
}) {
  const { settings, onRefreshState } = props;
  const [form, setForm] = useState<PrefsForm>(() => formFromSettings(settings));
  const [saving, setSaving] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [detectNotice, setDetectNotice] = useState<{
    tone: 'success' | 'warning';
    text: string;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const savedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
    };
  }, []);

  const update = <K extends keyof PrefsForm>(key: K, value: PrefsForm[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    setSaved(false);
  };

  const handleDetectAccount = async () => {
    setDetecting(true);
    setError(null);
    setSaved(false);
    setDetectNotice(null);
    try {
      const res = await sendUi({ type: 'profile.detectAccount' });
      if (res.profileLabel) {
        setForm((prev) => ({ ...prev, profileLabel: res.profileLabel }));
      }
      if (res.applied) {
        setDetectNotice({
          tone: 'success',
          text: res.email
            ? `已填入当前 Chrome 登录账号名称（${res.email}），并已自动保存。`
            : '已填入当前 Chrome 登录账号名称，并已自动保存。',
        });
      } else {
        setDetectNotice({
          tone: 'warning',
          text: '当前 Chrome 配置文件未检测到已登录的 Google 账号邮箱，请手动填写一个便于区分的名称',
        });
      }
      await onRefreshState();
    } catch (e) {
      setError(getErrorMessage(e, '自动获取 Chrome 登录账号失败'));
    } finally {
      setDetecting(false);
    }
  };

  const handleSave = async () => {
    setError(null);
    setDetectNotice(null);
    if (!form.syncBar && !form.syncOther && !form.syncMobile) {
      setError('请至少勾选一个同步范围（书签栏、其他书签或移动设备书签）。');
      return;
    }
    const debounce = Number(form.autoPushDebounceSeconds);
    if (!Number.isFinite(debounce) || debounce < 1 || debounce > 600) {
      setError('本地改动合并防抖秒数需在 1 到 600 秒之间。');
      return;
    }
    const interval = Number(form.pullIntervalMinutes);
    const minInterval = settings.backendType === 'weiyun' ? 1 : 0.5;
    if (!Number.isFinite(interval) || interval < minInterval || interval > 120) {
      setError(
        settings.backendType === 'weiyun'
          ? '微云定期拉取间隔需在 1 到 120 分钟之间（建议 3–5 分钟以上）。'
          : '定期拉取间隔分钟需在 0.5 到 120 分钟之间（最小 0.5 分钟）。',
      );
      return;
    }
    const threshold = Number(form.largeDeleteConfirmThreshold);
    if (!Number.isFinite(threshold) || threshold < 0) {
      setError('大额删除确认阈值需为不小于 0 的数字（0 表示不限制）。');
      return;
    }

    setSaving(true);
    try {
      await sendUi({
        type: 'settings.update',
        patch: {
          profileLabel: form.profileLabel.trim() || settings.profileLabel,
          syncBar: form.syncBar,
          syncOther: form.syncOther,
          syncMobile: form.syncMobile,
          autoSync: form.autoSync,
          autoPushDebounceSeconds: Number(debounce),
          pullIntervalMinutes: Number(interval),
          conflictPolicy: form.conflictPolicy,
          strictNodeConflict: form.strictNodeConflict,
          dedupeConcurrentUrl: form.dedupeConcurrentUrl,
          reuseResolutions: form.reuseResolutions,
          largeDeleteConfirmThreshold: Math.round(threshold),
        },
      });
      await onRefreshState();
      setSaved(true);
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
      savedTimerRef.current = window.setTimeout(() => setSaved(false), 2500);
    } catch (e) {
      setError(getErrorMessage(e, '保存偏好失败'));
    } finally {
      setSaving(false);
    }
  };

  const handleReset = () => {
    setForm(formFromSettings(settings));
    setError(null);
    setSaved(false);
    setDetectNotice(null);
  };

  return (
    <SectionCard
      id="prefs"
      title="同步与合并偏好"
      description="配置本机身份、同步目录范围、自动同步节奏以及并发冲突处理策略。"
    >
      <Field
        label="本机显示名称"
        htmlFor="prefs-profile-label"
        hint="会显示在提交历史的作者标签和冲突卡片里。默认自动填入 Chrome 登录账号邮箱，也可手动改为如“账号A·主力机”（手动修改保存后不再自动跟随邮箱变化）。"
      >
        <div className="input-row">
          <input
            id="prefs-profile-label"
            className="input input-grow"
            type="text"
            maxLength={80}
            value={form.profileLabel}
            onChange={(e) => update('profileLabel', e.target.value)}
          />
          <button
            type="button"
            className="btn btn-secondary"
            disabled={saving || detecting}
            onClick={() => void handleDetectAccount()}
          >
            {detecting ? <Spinner size="sm" /> : null}
            {detecting ? '正在获取…' : '自动获取 Chrome 登录账号'}
          </button>
        </div>
        <div className="btn-group" style={{ marginTop: '6px', alignItems: 'center' }}>
          <Badge tone={settings.profileLabelCustom ? 'neutral' : 'success'}>
            {settings.profileLabelCustom ? '自定义名称' : '自动跟随'}
          </Badge>
          <span className="text-xs text-secondary">
            {settings.profileLabelCustom
              ? '已使用自定义名称（手动修改保存后不再自动变化）'
              : '当前自动跟随 Chrome 登录账号（默认填入 Chrome 主账号邮箱）'}
          </span>
          {form.profileLabel.trim() !== settings.profileLabel ? (
            <span className="text-xs text-secondary">（名称有未保存修改，点击「保存偏好」生效）</span>
          ) : null}
        </div>
      </Field>

      {detectNotice ? (
        <Banner tone={detectNotice.tone} onClose={() => setDetectNotice(null)}>
          {detectNotice.text}
        </Banner>
      ) : null}

      <Field
        label="同步范围"
        hint="勾选需要参与同步的书签根目录，至少保留一个。「移动设备书签」指 Chrome 的移动端书签根目录（手机/平板 Chrome 同步到电脑的书签），默认勾选；本机没有可见的移动设备书签根目录时即使勾选也不会生效，也不会写入其它目录。托管（企业策略）目录不会被写入。"
      >
        <div className="form-grid-2" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }}>
          <label className={`checkbox-card${form.syncBar ? ' checked' : ''}`}>
            <input
              type="checkbox"
              checked={form.syncBar}
              onChange={(e) => update('syncBar', e.target.checked)}
            />
            <span>书签栏</span>
          </label>
          <label className={`checkbox-card${form.syncOther ? ' checked' : ''}`}>
            <input
              type="checkbox"
              checked={form.syncOther}
              onChange={(e) => update('syncOther', e.target.checked)}
            />
            <span>其他书签</span>
          </label>
          <label className={`checkbox-card${form.syncMobile ? ' checked' : ''}`}>
            <input
              type="checkbox"
              checked={form.syncMobile}
              onChange={(e) => update('syncMobile', e.target.checked)}
            />
            <span>移动设备书签</span>
          </label>
        </div>
      </Field>

      <label className={`checkbox-card${form.autoSync ? ' checked' : ''}`}>
        <input
          type="checkbox"
          checked={form.autoSync}
          onChange={(e) => update('autoSync', e.target.checked)}
        />
        <div>
          <div className="option-title">自动同步</div>
          <div className="option-desc">本地有改动防抖后自动合并推送，后台定期拉取远端更新。</div>
        </div>
      </label>

      <div className="form-grid-2">
        <Field
          label="本地改动合并防抖秒数"
          htmlFor="prefs-debounce"
          hint="本地文件夹建议 5 秒；微云建议 30 秒。"
        >
          <input
            id="prefs-debounce"
            className="input"
            type="number"
            min={1}
            max={600}
            step={1}
            value={form.autoPushDebounceSeconds}
            onChange={(e) => update('autoPushDebounceSeconds', e.target.value)}
          />
        </Field>
        <Field
          label="定期拉取间隔（分钟）"
          htmlFor="prefs-pull-interval"
          hint="本地建议 1 分钟；微云建议 5 分钟以减少接口请求、避免 190054 频率限制（微云定时拉取下限 2 分钟）。"
        >
          <input
            id="prefs-pull-interval"
            className="input"
            type="number"
            min={settings.backendType === 'weiyun' ? 1 : 0.5}
            max={120}
            step={0.5}
            value={form.pullIntervalMinutes}
            onChange={(e) => update('pullIntervalMinutes', e.target.value)}
          />
        </Field>
      </div>

      <div className="info-box">
        <div className="fw-semibold mb-0" style={{ color: 'var(--text)' }}>
          三方合并基础规则（固定规则）
        </div>
        以基线为准的三方合并：只有一方改了书签（包括一方刚删除、另一方未改）会直接按改动方生效，不弹冲突；B 刚删了而 A 还是旧版，同步 A 时 A 会自动删除。以下选项只影响“基线之后双方都改了同一项且结果不同”的情况。
      </div>

      <Field label="并发冲突策略">
        <div className="form-stack" style={{ gap: '8px' }}>
          <label className={`option-card${form.conflictPolicy === 'manual' ? ' checked' : ''}`}>
            <input
              type="radio"
              name="conflictPolicy"
              checked={form.conflictPolicy === 'manual'}
              onChange={() => update('conflictPolicy', 'manual')}
            />
            <div>
              <div className="option-title">人工处理并发冲突（默认，推荐）</div>
              <div className="option-desc">
                双方分歧交给你在冲突页决定，结果写回仓库后其它账号不再重复解决。
              </div>
            </div>
          </label>
          <label className={`option-card${form.conflictPolicy === 'newest-wins' ? ' checked' : ''}`}>
            <input
              type="radio"
              name="conflictPolicy"
              checked={form.conflictPolicy === 'newest-wins'}
              onChange={() => update('conflictPolicy', 'newest-wins')}
            />
            <div>
              <div className="option-title">并发冲突按最新时间自动选边</div>
              <div className="option-desc">
                自动选时间较新一方并记录到仓库，其它账号直接继承。
              </div>
            </div>
          </label>
        </div>
      </Field>

      <div className="form-stack" style={{ gap: '8px' }}>
        <label className={`checkbox-card${form.strictNodeConflict ? ' checked' : ''}`}>
          <input
            type="checkbox"
            checked={form.strictNodeConflict}
            onChange={(e) => update('strictNodeConflict', e.target.checked)}
          />
          <div>
            <div className="option-title">严格节点冲突</div>
            <div className="option-desc">
              同一书签/文件夹只要双方都有任意字段修改（即使一个改标题一个改 URL）也算冲突（默认关闭：非重叠字段安全自动合并）。
            </div>
          </div>
        </label>

        <label className={`checkbox-card${form.dedupeConcurrentUrl ? ' checked' : ''}`}>
          <input
            type="checkbox"
            checked={form.dedupeConcurrentUrl}
            onChange={(e) => update('dedupeConcurrentUrl', e.target.checked)}
          />
          <div>
            <div className="option-title">并发新增相同书签自动去重</div>
            <div className="option-desc">同一目录下相同 URL 合并为一个书签。</div>
          </div>
        </label>

        <label className={`checkbox-card${form.reuseResolutions ? ' checked' : ''}`}>
          <input
            type="checkbox"
            checked={form.reuseResolutions}
            onChange={(e) => update('reuseResolutions', e.target.checked)}
          />
          <div>
            <div className="option-title">自动复用历史冲突决定</div>
            <div className="text-xs text-secondary">
              其它账号或离线旧分歧命中已解决记录时不再重复询问。
            </div>
          </div>
        </label>
      </div>

      <Field
        label="大额删除确认阈值"
        htmlFor="prefs-delete-threshold"
        hint="一次同步将删除的书签/文件夹数超过该值时需人工确认，0 表示不启用确认限制（默认 50）。"
      >
        <input
          id="prefs-delete-threshold"
          className="input"
          type="number"
          min={0}
          step={1}
          value={form.largeDeleteConfirmThreshold}
          onChange={(e) => update('largeDeleteConfirmThreshold', e.target.value)}
        />
      </Field>

      {error ? (
        <Banner tone="danger" onClose={() => setError(null)}>
          {error}
        </Banner>
      ) : null}

      <div className="btn-group" style={{ alignItems: 'center' }}>
        <button
          type="button"
          className="btn btn-primary"
          disabled={saving}
          onClick={() => void handleSave()}
        >
          {saving ? <Spinner size="sm" /> : null}
          {saving ? '保存中…' : '保存偏好'}
        </button>
        <button type="button" className="btn btn-secondary" disabled={saving} onClick={handleReset}>
          放弃更改
        </button>
        {saved ? (
          <span className="text-sm text-success fw-medium" role="status">
            ✓ 已保存
          </span>
        ) : null}
      </div>
    </SectionCard>
  );
}
