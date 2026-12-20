import { FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import {
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signOut,
  User,
} from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
} from 'firebase/firestore';
import {
  Activity,
  ArrowDownToLine,
  ArrowUpRight,
  CircleHelp,
  LogOut,
  PlusCircle,
  ShieldCheck,
  Wallet,
  Zap,
} from 'lucide-react';
import { auth, db } from './firebase';
import { normalizeKenyanPhone } from './phone';
import {
  ActiveGame,
  cashOutDemoRound,
  DEMO_SETTINGS,
  ensureDemoWallet,
  multiplierAt,
  recordDemoCrash,
  startDemoRound,
  topUpDemoCredits,
} from './gameService';

type WalletData = { balance?: number; currency?: string };
type Round = {
  id: string;
  result?: 'CASHED_OUT' | 'CRASHED';
  multiplier?: number;
  stake?: number;
  createdAt?: { seconds: number };
};
type AuthMode = 'login' | 'register' | 'reset';

const money = (n: number) =>
  new Intl.NumberFormat('en-KE', { maximumFractionDigits: 2 }).format(n);

const isValidEmail = (value: string) =>
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());

const API_URL = ((import.meta.env.VITE_API_URL as string | undefined) || '').replace(/\/+$/, '');
const PAYMENTS_ENABLED = Boolean(API_URL);

const maskEmail = (raw: string) => {
  const [name, domain] = raw.split('@');
  if (!name || !domain) return 'your recovery email';
  const shown = name.length <= 2 ? name[0] : name.slice(0, 2);
  return `${shown}***@${domain}`;
};

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [authMode, setAuthMode] = useState<AuthMode>('login');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [resetIdentifier, setResetIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [adult, setAdult] = useState(false);

  const [balance, setBalance] = useState(0);
  const [stake, setStake] = useState(10);
  const [autoCashout, setAutoCashout] = useState('2.00');
  const [multiplier, setMultiplier] = useState(1);
  const [active, setActive] = useState<ActiveGame | null>(null);
  const [history, setHistory] = useState<Round[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [noticeTone, setNoticeTone] = useState<'info' | 'success' | 'error'>(
    'info'
  );
  const [roundState, setRoundState] = useState<
    'IDLE' | 'RUNNING' | 'CASHED_OUT' | 'CRASHED'
  >('IDLE');

  const [payPanel, setPayPanel] = useState<null | 'deposit' | 'withdraw'>(null);
  const [payAmount, setPayAmount] = useState('');
  const settlingRef = useRef(false);

  const showNotice = (
    message: string,
    tone: 'info' | 'success' | 'error' = 'info'
  ) => {
    setNotice(message);
    setNoticeTone(tone);
  };

  useEffect(() => onAuthStateChanged(auth, setUser), []);

  useEffect(() => {
    if (!user) return;
    const unsub = onSnapshot(
      doc(db, 'users', user.uid),
      (snap) => {
        const data = snap.data() as WalletData | undefined;
        setBalance(typeof data?.balance === 'number' ? data.balance : 0);
      },
      (err) => {
        showNotice(`Could not read wallet: ${err.message}`, 'error');
      }
    );

    ensureDemoWallet(user.uid, { email: user.email })
      .then((res) => setBalance(res.balance))
      .catch((e) => showNotice((e as Error).message, 'error'));

    return unsub;
  }, [user]);

  useEffect(() => {
    if (!user) return;
    const q = query(
      collection(db, 'publicRounds'),
      orderBy('createdAt', 'desc'),
      limit(12)
    );
    return onSnapshot(
      q,
      (snap) => {
        setHistory(
          snap.docs.map((d) => ({ id: d.id, ...(d.data() as object) } as Round))
        );
      },
      () => {}
    );
  }, [user]);

  useEffect(() => {
    if (!active || roundState !== 'RUNNING' || !user) return;
    settlingRef.current = false;

    const timer = window.setInterval(() => {
      if (settlingRef.current) return;
      const elapsed = Date.now() - active.startedAt;
      const m = Math.max(1, multiplierAt(elapsed));

      if (m >= active.crashPoint) {
        settlingRef.current = true;
        window.clearInterval(timer);
        setMultiplier(active.crashPoint);
        setRoundState('CRASHED');
        setActive(null);
        showNotice(
          `Crashed at ${active.crashPoint.toFixed(2)}x. Your stake was lost.`,
          'error'
        );
        recordDemoCrash(user.uid, active).catch(() => {});
        return;
      }

      setMultiplier(m);

      const target = Number(autoCashout);
      if (target >= 1.01 && m >= target) {
        settlingRef.current = true;
        window.clearInterval(timer);
        cashOutDemoRound(user.uid, active, target)
          .then((res) => {
            setBalance(res.balance);
            setMultiplier(res.multiplier);
            setRoundState('CASHED_OUT');
            setActive(null);
            showNotice(
              `Auto cash-out: ${res.multiplier.toFixed(2)}x · +${money(
                res.payout
              )} CR`,
              'success'
            );
          })
          .catch((e) => {
            setRoundState('CRASHED');
            setActive(null);
            showNotice((e as Error).message, 'error');
          });
      }
    }, 60);

    return () => window.clearInterval(timer);
  }, [active, roundState, autoCashout, user]);

  const switchAuthMode = (next: AuthMode) => {
    setAuthMode(next);
    setNotice('');
    setNoticeTone('info');
    if (next === 'reset' && phone.trim() && !resetIdentifier.trim()) {
      setResetIdentifier(phone.trim());
    }
  };

  const resolveEmailFromPhone = async (
    phone254: string
  ): Promise<string | null> => {
    const snap = await getDoc(doc(db, 'phoneDirectory', phone254));
    if (!snap.exists()) return null;
    const data = snap.data() as { email?: string };
    return typeof data.email === 'string' && isValidEmail(data.email)
      ? data.email.trim().toLowerCase()
      : null;
  };

  const handleAuthSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setNotice('');

    // --- RESET PASSWORD (accepts phone number OR recovery email) ---
    if (authMode === 'reset') {
      const raw = resetIdentifier.trim();
      if (!raw) {
        showNotice('Enter your phone number or recovery email.', 'error');
        return;
      }

      setBusy(true);
      try {
        let targetEmail: string | null = null;
        if (raw.includes('@')) {
          if (!isValidEmail(raw)) {
            showNotice('Enter a valid email address.', 'error');
            return;
          }
          targetEmail = raw.toLowerCase();
        } else {
          const phone254 = normalizeKenyanPhone(raw);
          if (!phone254) {
            showNotice(
              'Enter a valid Kenyan phone number (e.g. 0712 345 678) or recovery email.',
              'error'
            );
            return;
          }
          targetEmail = await resolveEmailFromPhone(phone254);
          if (!targetEmail) {
            showNotice(
              'No account with a recovery email was found for that phone number.',
              'error'
            );
            return;
          }
        }

        await sendPasswordResetEmail(auth, targetEmail);
        showNotice(
          `Password reset link sent to ${maskEmail(
            targetEmail
          )}. Check your inbox (and spam folder).`,
          'success'
        );
      } catch (err) {
        const code = (err as { code?: string }).code || '';
        if (code === 'auth/too-many-requests') {
          showNotice(
            'Too many reset requests. Please wait a bit and try again.',
            'error'
          );
        } else if (code === 'auth/user-not-found') {
          showNotice('No account was found with that email address.', 'error');
        } else {
          showNotice(
            'Could not send reset email. Make sure Email/Password sign-in is enabled in Firebase Authentication.',
            'error'
          );
        }
      } finally {
        setBusy(false);
      }
      return;
    }

    // --- REGISTER (phone + recovery email + password) ---
    const phone254 = normalizeKenyanPhone(phone);
    if (!phone254) {
      showNotice(
        'Enter a valid Kenyan phone number, e.g. 0712 345 678.',
        'error'
      );
      return;
    }

    if (password.length < 6) {
      showNotice('Password must be at least 6 characters.', 'error');
      return;
    }

    if (authMode === 'register') {
      const cleanEmail = email.trim().toLowerCase();
      if (!isValidEmail(cleanEmail)) {
        showNotice(
          'Enter a valid recovery email so you can reset your password if you forget it.',
          'error'
        );
        return;
      }
      if (!adult) {
        showNotice('You must be 18 or older to register.', 'error');
        return;
      }

      setBusy(true);
      try {
        const existing = await getDoc(doc(db, 'phoneDirectory', phone254));
        if (existing.exists()) {
          showNotice(
            'This phone number is already registered. Sign in instead.',
            'error'
          );
          return;
        }

        const cred = await createUserWithEmailAndPassword(
          auth,
          cleanEmail,
          password
        );

        await Promise.all([
          setDoc(doc(db, 'phoneDirectory', phone254), {
            uid: cred.user.uid,
            phone: phone254,
            email: cleanEmail,
            createdAt: serverTimestamp(),
          }),
          ensureDemoWallet(cred.user.uid, {
            email: cleanEmail,
            phone: phone254,
          }),
        ]);
      } catch (err) {
        const code = (err as { code?: string }).code || '';
        if (code === 'auth/email-already-in-use') {
          showNotice(
            'That recovery email is already linked to an account. Sign in or use Forgot password.',
            'error'
          );
        } else if (code === 'auth/operation-not-allowed') {
          showNotice(
            'Sign-in is not enabled yet. Enable Email/Password in Firebase Authentication.',
            'error'
          );
        } else {
          showNotice('Could not create account. Please try again.', 'error');
        }
      } finally {
        setBusy(false);
      }
      return;
    }

    // --- LOGIN (phone + password) ---
    setBusy(true);
    try {
      const linkedEmail = await resolveEmailFromPhone(phone254);
      if (!linkedEmail) {
        showNotice(
          'No account found for that phone number. Create an account first.',
          'error'
        );
        return;
      }
      await signInWithEmailAndPassword(auth, linkedEmail, password);
    } catch (err) {
      const code = (err as { code?: string }).code || '';
      if (
        code === 'auth/invalid-credential' ||
        code === 'auth/wrong-password' ||
        code === 'auth/user-not-found'
      ) {
        showNotice(
          'Wrong phone number or password. Use "Forgot password?" below if needed.',
          'error'
        );
      } else if (code === 'auth/too-many-requests') {
        showNotice('Too many attempts. Try again later.', 'error');
      } else if (code === 'auth/operation-not-allowed') {
        showNotice(
          'Sign-in is not enabled yet. Enable Email/Password in Firebase Authentication.',
          'error'
        );
      } else {
        showNotice('Could not sign in. Please try again.', 'error');
      }
    } finally {
      setBusy(false);
    }
  };

  const play = async () => {
    if (!user || busy || active) return;
    setBusy(true);
    showNotice('');
    try {
      const res = await startDemoRound(user.uid, stake);
      setBalance(res.balance);
      setActive(res.game);
      setMultiplier(1);
      setRoundState('RUNNING');
      showNotice('Round started. Cash out before the crash.', 'info');
    } catch (err) {
      showNotice((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const cash = async () => {
    if (!user || !active || busy || settlingRef.current) return;
    settlingRef.current = true;
    setBusy(true);
    try {
      const res = await cashOutDemoRound(user.uid, active);
      setBalance(res.balance);
      setMultiplier(res.multiplier);
      setRoundState('CASHED_OUT');
      setActive(null);
      showNotice(
        `Cashed out at ${res.multiplier.toFixed(2)}x · +${money(res.payout)} CR`,
        'success'
      );
    } catch (err) {
      setRoundState('CRASHED');
      setActive(null);
      showNotice((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const addDemoCredits = async () => {
    if (!user || busy) return;
    setBusy(true);
    try {
      const next = await topUpDemoCredits(user.uid);
      setBalance(next);
      showNotice(
        `Added ${money(DEMO_SETTINGS.topUpAmount)} demo credits.`,
        'success'
      );
    } catch (err) {
      showNotice((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const submitPayment = async () => {
    if (!user || !payPanel || !API_URL) return;
    const amt = Number(payAmount);
    const isDep = payPanel === 'deposit';
    const lo = isDep ? 10 : 50;
    const hi = 20000;
    if (!Number.isInteger(amt) || amt < lo || amt > hi) {
      showNotice(`Enter a whole amount between ${lo} and ${hi} KES.`, 'error');
      return;
    }
    setBusy(true);
    showNotice('');
    try {
      const token = await user.getIdToken();
      const resp = await fetch(`${API_URL}/api/${isDep ? 'deposit' : 'withdraw'}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ amount: amt }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        throw new Error(data.error || 'Payment request failed.');
      }
      if (!isDep && typeof data.balance === 'number') {
        setBalance(data.balance);
      }
      showNotice(
        isDep
          ? 'Check your phone and enter your M-Pesa PIN to complete the deposit.'
          : 'Withdrawal sent to your registered M-Pesa number.',
        'success'
      );
      setPayPanel(null);
      setPayAmount('');
    } catch (err) {
      showNotice((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const chartHeight = useMemo(
    () => Math.min(82, Math.max(8, (multiplier - 1) * 18)),
    [multiplier]
  );

  if (!user) {
    return (
      <main className="auth-shell">
        <div className="brand">
          <span className="brand-mark">P</span>
          <span>PAKAKUMI</span>
        </div>
        <section className="auth-card">
          <div className="eyebrow">PAA · CRASH GAME (SPARK FREE PLAN)</div>
          <h1>
            {authMode === 'register'
              ? 'Create your account'
              : authMode === 'reset'
                ? 'Reset your password'
                : 'Welcome back'}
          </h1>
          <p className="muted">
            {authMode === 'register'
              ? 'Use your Kenyan phone number and a recovery email for free password resets.'
              : authMode === 'reset'
                ? 'Enter your phone number or recovery email to receive a free password reset link.'
                : 'Sign in with your phone number and password.'}
          </p>

          <form onSubmit={handleAuthSubmit}>
            {authMode === 'reset' ? (
              <>
                <label htmlFor="reset-id">Phone number or recovery email</label>
                <input
                  id="reset-id"
                  value={resetIdentifier}
                  onChange={(e) => setResetIdentifier(e.target.value)}
                  type="text"
                  autoComplete="username"
                  placeholder="0712 345 678 or you@example.com"
                  required
                />
              </>
            ) : (
              <>
                <label htmlFor="auth-phone">Phone number</label>
                <input
                  id="auth-phone"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  type="tel"
                  inputMode="tel"
                  autoComplete="tel"
                  placeholder="0712 345 678"
                  required
                />
              </>
            )}

            {authMode === 'register' && (
              <>
                <label htmlFor="auth-email">Recovery email (for password reset)</label>
                <input
                  id="auth-email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  type="email"
                  autoComplete="email"
                  placeholder="you@example.com"
                  required
                />
              </>
            )}

            {authMode !== 'reset' && (
              <>
                <label htmlFor="auth-password">Password</label>
                <input
                  id="auth-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  type="password"
                  autoComplete={
                    authMode === 'register' ? 'new-password' : 'current-password'
                  }
                  placeholder="At least 6 characters"
                  required
                />
              </>
            )}

            {authMode === 'login' && (
              <div className="auth-links-inline">
                <button
                  type="button"
                  className="inline-link"
                  onClick={() => switchAuthMode('reset')}
                >
                  Forgot password?
                </button>
              </div>
            )}

            {authMode === 'register' && (
              <label className="check">
                <input
                  type="checkbox"
                  checked={adult}
                  onChange={(e) => setAdult(e.target.checked)}
                />
                I confirm that I am 18 or older.
              </label>
            )}

            <button className="primary full" type="submit" disabled={busy}>
              {busy
                ? 'Please wait...'
                : authMode === 'register'
                  ? 'Create account'
                  : authMode === 'reset'
                    ? 'Send reset link'
                    : 'Sign in'}
            </button>
          </form>

          {authMode === 'login' && (
            <button
              type="button"
              className="link-btn"
              onClick={() => switchAuthMode('register')}
            >
              New here? Create an account
            </button>
          )}
          {authMode === 'register' && (
            <button
              type="button"
              className="link-btn"
              onClick={() => switchAuthMode('login')}
            >
              Already have an account? Sign in
            </button>
          )}
          {authMode === 'reset' && (
            <button
              type="button"
              className="link-btn"
              onClick={() => switchAuthMode('login')}
            >
              Back to sign in
            </button>
          )}

          {notice && (
            <p
              className={`notice ${
                noticeTone === 'success'
                  ? 'success'
                  : noticeTone === 'error'
                    ? 'error'
                    : ''
              }`}
            >
              {notice}
            </p>
          )}

          <p className="tiny">
            18+ only. Demo build running on Firebase Spark (free tier). No SMS
            charges.
          </p>
        </section>
      </main>
    );
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark">P</span>
          <span>PAKAKUMI</span>
          <span className="demo-tag">SPARK DEMO</span>
        </div>
        <div className="top-actions">
          <div className="balance">
            <Wallet size={16} />
            <span>
              {money(balance)} <small>credits</small>
            </span>
          </div>
          <button
            className="icon-btn"
            title="Sign out"
            onClick={() => signOut(auth)}
          >
            <LogOut size={18} />
          </button>
        </div>
      </header>

      <main className="layout">
        <section className="main-column">
          <div className="page-heading">
            <div>
              <div className="eyebrow">DEMO GAME ROOM</div>
              <h1>
                Paa <span>Crash</span>
              </h1>
              <p className="muted">
                Watch the multiplier climb. Cash out before it crashes.
              </p>
            </div>
            <div className="live-pill">
              <i /> {API_URL ? 'BLUEPAY M-PESA · 10% EDGE' : '10% HOUSE EDGE · DEMO'}
            </div>
          </div>

          <section className="game-panel">
            <div className="game-top">
              <span>
                <Activity size={15} /> MULTIPLIER
              </span>
              <span className="round-status">
                {roundState === 'RUNNING'
                  ? 'ROUND IN PROGRESS'
                  : roundState === 'CASHED_OUT'
                    ? 'CASHED OUT'
                    : roundState === 'CRASHED'
                      ? 'ROUND ENDED'
                      : 'READY'}
              </span>
            </div>

            <div
              className="chart"
              style={
                { '--chart-height': `${chartHeight}%` } as React.CSSProperties
              }
            >
              <div className="grid-lines" />
              <div className="chart-glow" />
              <svg
                viewBox="0 0 800 300"
                preserveAspectRatio="none"
                className="chart-svg"
              >
                <path
                  d={
                    roundState === 'RUNNING'
                      ? `M 0 280 Q 130 270 210 235 T 390 170 T 560 ${Math.max(
                          35,
                          180 - chartHeight * 1.4
                        )} T 800 ${Math.max(12, 280 - chartHeight * 3)}`
                      : 'M 0 280 Q 130 270 210 235 T 390 170 T 560 120 T 800 55'
                  }
                  className="chart-path"
                />
              </svg>
              <div className="multiplier-readout">
                <strong className={roundState === 'CRASHED' ? 'red' : ''}>
                  {multiplier.toFixed(2)}x
                </strong>
                <span>
                  {roundState === 'RUNNING'
                    ? 'MULTIPLIER RISING'
                    : roundState === 'CRASHED'
                      ? 'CRASHED'
                      : roundState === 'CASHED_OUT'
                        ? 'WIN SECURED'
                        : 'PLACE YOUR DEMO BET'}
                </span>
              </div>
            </div>

            <div className="game-controls">
              <div className="control-grid">
                <div className="field">
                  <label>DEMO STAKE</label>
                  <div className="stake-input">
                    <input
                      type="number"
                      min={DEMO_SETTINGS.minStake}
                      max={DEMO_SETTINGS.maxStake}
                      value={stake}
                      onChange={(e) =>
                        setStake(
                          Math.max(
                            DEMO_SETTINGS.minStake,
                            Math.min(
                              DEMO_SETTINGS.maxStake,
                              Number(e.target.value)
                            )
                          )
                        )
                      }
                    />
                    <span>CR</span>
                  </div>
                  <div className="quick-stakes">
                    {[10, 25, 50, 100].map((v) => (
                      <button
                        key={v}
                        type="button"
                        onClick={() => setStake(v)}
                        className={stake === v ? 'selected' : ''}
                      >
                        {v}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="field">
                  <label>AUTO CASH-OUT</label>
                  <div className="stake-input">
                    <input
                      value={autoCashout}
                      onChange={(e) => setAutoCashout(e.target.value)}
                      type="number"
                      min="0"
                      step="0.01"
                    />
                    <span>x</span>
                  </div>
                  <p className="field-hint">
                    Set 0 to disable automatic cash-out.
                  </p>
                </div>
              </div>

              <div className="button-row">
                <button
                  className="primary play-btn"
                  disabled={
                    busy ||
                    !!active ||
                    stake < DEMO_SETTINGS.minStake ||
                    stake > DEMO_SETTINGS.maxStake ||
                    stake > balance
                  }
                  onClick={play}
                >
                  <Zap size={17} />
                  {busy ? 'PLEASE WAIT' : 'START DEMO ROUND'}
                </button>
                <button
                  className="cash-btn"
                  disabled={!active || busy}
                  onClick={cash}
                >
                  <ArrowUpRight size={17} /> CASH OUT
                </button>
              </div>

              <div
                className={`notice-line ${
                  noticeTone === 'success'
                    ? 'ok'
                    : noticeTone === 'error'
                      ? 'bad'
                      : ''
                }`}
              >
                {notice ||
                  'Demo credits have no cash value and cannot be withdrawn.'}
              </div>
            </div>
          </section>

          <section className="history-panel">
            <div className="section-title">
              <div>
                <h2>Recent rounds</h2>
                <p className="muted">Latest round results</p>
              </div>
              <span className="history-count">{history.length} rounds</span>
            </div>
            <div className="round-list">
              {history.length ? (
                history.map((r) => (
                  <div className="round-chip" key={r.id}>
                    <span
                      className={
                        r.result === 'CASHED_OUT' ? 'green-dot' : 'red-dot'
                      }
                    />
                    <b>{(r.multiplier || 1).toFixed(2)}x</b>
                  </div>
                ))
              ) : (
                <p className="empty">Your recent rounds will appear here.</p>
              )}
            </div>
          </section>
        </section>

        <aside className="side-column">
          <section className="side-card">
            <div className="side-title">
              <Wallet size={17} />
              <h3>Demo wallet</h3>
            </div>
            <div className="wallet-amount">
              {money(balance)} <small>CR</small>
            </div>
            <p className="muted small">
              Free demo credits · no monetary value
            </p>
            <div className="wallet-actions">
              <button
                type="button"
                className={PAYMENTS_ENABLED ? 'enabled' : ''}
                disabled={!PAYMENTS_ENABLED || busy}
                onClick={() => {
                  setPayPanel(payPanel === 'deposit' ? null : 'deposit');
                  setPayAmount('');
                }}
              >
                <ArrowDownToLine size={15} /> Deposit
              </button>
              <button
                type="button"
                className={PAYMENTS_ENABLED ? 'enabled' : ''}
                disabled={!PAYMENTS_ENABLED || busy || !!active}
                onClick={() => {
                  setPayPanel(payPanel === 'withdraw' ? null : 'withdraw');
                  setPayAmount('');
                }}
              >
                <ArrowUpRight size={15} /> Withdraw
              </button>
            </div>
            {PAYMENTS_ENABLED && payPanel && (
              <div className="pay-panel">
                <label>
                  {payPanel === 'deposit'
                    ? 'Deposit amount (10–20,000 KES)'
                    : 'Withdraw amount (50–20,000 KES)'}
                </label>
                <input
                  type="number"
                  inputMode="numeric"
                  min="1"
                  value={payAmount}
                  onChange={(e) => setPayAmount(e.target.value)}
                  placeholder="e.g. 500"
                />
                <p className="muted small">
                  {payPanel === 'deposit'
                    ? 'You will receive an M-Pesa prompt on your registered phone.'
                    : 'Paid directly to your registered M-Pesa number.'}
                </p>
                <button
                  type="button"
                  className="primary full"
                  disabled={busy}
                  onClick={submitPayment}
                >
                  {busy
                    ? 'Please wait...'
                    : payPanel === 'deposit'
                      ? 'Send M-Pesa prompt'
                      : 'Withdraw to M-Pesa'}
                </button>
              </div>
            )}
            <button
              type="button"
              className="topup-btn"
              disabled={busy || !!active}
              onClick={addDemoCredits}
            >
              <PlusCircle size={15} /> Add {DEMO_SETTINGS.topUpAmount} demo
              credits
            </button>
            {!PAYMENTS_ENABLED && (
              <div className="disabled-note">
                Connect your Vercel API URL (VITE_API_URL) in GitHub Variables to
                enable BluePay M-Pesa deposits &amp; withdrawals.
              </div>
            )}
          </section>

          <section className="side-card">
            <div className="side-title">
              <ShieldCheck size={17} />
              <h3>Hosting plan</h3>
            </div>
            <div className="security-row">
              <span>Firebase plan</span>
              <b className="ok">Spark (Free)</b>
            </div>
            <div className="security-row">
              <span>Login</span>
              <b className="ok">Phone + Password</b>
            </div>
            <div className="security-row">
              <span>Password reset</span>
              <b className="ok">Recovery email</b>
            </div>
            <div className="security-row">
              <span>SMS OTP cost</span>
              <b className="ok">Free (none used)</b>
            </div>
          </section>

          <section className="side-card help-card">
            <div className="side-title">
              <CircleHelp size={17} />
              <h3>How to play</h3>
            </div>
            <ol>
              <li>Choose your demo stake.</li>
              <li>Start a round and watch the multiplier.</li>
              <li>Cash out before the hidden crash point.</li>
              <li>If the crash happens first, your stake is lost.</li>
            </ol>
          </section>

          <p className="responsible">
            For demonstration and software testing only. Runs on Firebase Spark
            (no billing account needed).
          </p>
        </aside>
      </main>

      <footer>
        PAKAKUMI © 2026 <span>·</span> SPARK PLAN BUILD · DEMO CREDITS ONLY
      </footer>
    </div>
  );
}
