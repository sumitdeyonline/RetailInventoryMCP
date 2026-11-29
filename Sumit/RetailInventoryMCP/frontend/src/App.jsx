import React, { useState, useRef, useEffect } from 'react';
import {
  Send,
  Store,
  Clock,
  MessageSquare,
  Plus,
  Trash2,
  X,
  PanelLeft,
  ShieldAlert,
} from 'lucide-react';
import './index.css';

const SESSIONS_STORAGE_KEY = 'retail_inventory_sessions';
const MAX_STORED_SESSIONS = 20;
const MAX_MESSAGE_LENGTH = 500;
const BLOCKED_HISTORY_CATEGORIES = new Set(['pii_or_secret', 'prompt_injection']);

const WELCOME_MESSAGE = {
  role: 'ai',
  content:
    "Hello! I'm your Retail Inventory Assistant. Start a topic here and ask follow-up questions within the same session, or click New Chat to start a fresh session.",
};

function generateSessionId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '');
  }
  return `sess_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function createEmptySession(id = generateSessionId()) {
  const now = Date.now();
  return {
    id,
    title: 'New Session',
    messages: [WELCOME_MESSAGE],
    createdAt: now,
    updatedAt: now,
  };
}

function loadStoredSessions() {
  try {
    const raw = localStorage.getItem(SESSIONS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (s) =>
        s &&
        typeof s.id === 'string' &&
        typeof s.title === 'string' &&
        Array.isArray(s.messages) &&
        s.messages.length > 0
    );
  } catch {
    return [];
  }
}

function formatTimestamp(timestamp) {
  if (!timestamp) return '';
  const diffSeconds = Math.floor((Date.now() - timestamp) / 1000);
  if (diffSeconds < 60) return 'Just now';
  if (diffSeconds < 3600) return `${Math.floor(diffSeconds / 60)}m ago`;
  if (diffSeconds < 86400) return `${Math.floor(diffSeconds / 3600)}h ago`;
  return new Date(timestamp).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  });
}

function countUserQuestions(messages) {
  return messages.filter((m) => m.role === 'user').length;
}

function getApiConfig() {
  const chatUrl = import.meta.env.VITE_API_URL || '/api/chat';
  const apiBase = chatUrl.replace(/\/chat\/?$/, '');
  const headers = {
    'Content-Type': 'application/json',
  };
  if (import.meta.env.VITE_APP_API_KEY) {
    headers['X-API-Key'] = import.meta.env.VITE_APP_API_KEY;
  }
  return { chatUrl, apiBase, headers };
}

function App() {
  const [sessions, setSessions] = useState(loadStoredSessions);
  const [activeSession, setActiveSession] = useState(() => {
    const saved = loadStoredSessions();
    return saved.length > 0 ? saved[0] : createEmptySession();
  });
  const [input, setInput] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [isSidebarOpen, setIsSidebarOpen] = useState(true);
  const messagesEndRef = useRef(null);
  const inputRef = useRef(null);

  const messages = activeSession.messages;

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  };

  useEffect(() => {
    scrollToBottom();
  }, [messages, isLoading]);

  useEffect(() => {
    try {
      localStorage.setItem(SESSIONS_STORAGE_KEY, JSON.stringify(sessions));
    } catch {
      // Ignore storage errors (e.g., private browsing quota)
    }
  }, [sessions]);

  const upsertStoredSession = (updatedSession) => {
    setSessions((prev) => {
      const others = prev.filter((s) => s.id !== updatedSession.id);
      return [updatedSession, ...others].slice(0, MAX_STORED_SESSIONS);
    });
  };

  const handleNewChat = async () => {
    if (isLoading) return;

    let newId = generateSessionId();
    try {
      const { apiBase, headers } = getApiConfig();
      const resp = await fetch(`${apiBase}/sessions`, {
        method: 'POST',
        headers,
      });
      if (resp.ok) {
        const data = await resp.json();
        if (data.session_id) {
          newId = data.session_id;
        }
      }
    } catch {
      // Fall back to client-generated session ID if offline
    }

    const freshSession = createEmptySession(newId);
    setActiveSession(freshSession);
    setInput('');
    inputRef.current?.focus();
  };

  const handleSelectSession = (session) => {
    if (isLoading) return;
    setActiveSession(session);
    inputRef.current?.focus();
  };

  const deleteBackendSession = (sessionId) => {
    const { apiBase, headers } = getApiConfig();
    fetch(`${apiBase}/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
      headers,
    }).catch(() => {
      // Best-effort backend cleanup
    });
  };

  const handleRemoveSession = (e, sessionId) => {
    e.stopPropagation();
    deleteBackendSession(sessionId);

    setSessions((prev) => {
      const remaining = prev.filter((s) => s.id !== sessionId);
      if (activeSession.id === sessionId) {
        setActiveSession(remaining.length > 0 ? remaining[0] : createEmptySession());
      }
      return remaining;
    });
  };

  const handleClearAllSessions = () => {
    sessions.forEach((s) => deleteBackendSession(s.id));
    setSessions([]);
    setActiveSession(createEmptySession());
  };

  const sendMessage = async (rawMessage) => {
    const userMessage = rawMessage.trim();
    if (!userMessage || isLoading) return;

    const currentSession = activeSession;
    const priorHistory = currentSession.messages
      .slice(1) // omit initial welcome banner
      .filter((m) => !m.guardrail)
      .slice(-20)
      .map((m) => ({ role: m.role, content: m.content }));

    const nextUserMessages = [...currentSession.messages, { role: 'user', content: userMessage }];
    const pendingSession = {
      ...currentSession,
      messages: nextUserMessages,
      updatedAt: Date.now(),
    };

    setInput('');
    setActiveSession(pendingSession);
    setIsLoading(true);

    try {
      const { chatUrl, headers } = getApiConfig();

      const response = await fetch(chatUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          message: userMessage,
          session_id: currentSession.id,
          history: priorHistory,
        }),
      });

      if (response.status === 429) {
        const errData = await response.json().catch(() => ({}));
        const rateLimitMsg = {
          role: 'ai',
          content: errData.detail || 'Too many requests. Please wait a moment before trying again.',
          guardrail: true,
        };
        setActiveSession((prev) => ({
          ...prev,
          messages: [...prev.messages, rateLimitMsg],
          updatedAt: Date.now(),
        }));
        return;
      }

      if (!response.ok) {
        const errData = await response.json().catch(() => ({}));
        throw new Error(errData.detail || 'Failed to connect to backend');
      }

      const data = await response.json();
      const resolvedSessionId = data.session_id || currentSession.id;
      const isBlockedSensitive = BLOCKED_HISTORY_CATEGORIES.has(data.guardrail_category);

      const aiMsg = {
        role: 'ai',
        content: data.response,
        guardrail: Boolean(data.guardrail_triggered),
      };

      const hasPriorUserTurns = countUserQuestions(currentSession.messages) > 0;
      const nextTitle =
        !hasPriorUserTurns && !isBlockedSensitive
          ? userMessage
          : currentSession.title;

      const completedSession = {
        ...pendingSession,
        id: resolvedSessionId,
        title: nextTitle,
        messages: [...nextUserMessages, aiMsg],
        updatedAt: Date.now(),
      };

      setActiveSession(completedSession);

      // Persist session in Recent Searches (skip persisting if the only message was blocked PII/injection)
      if (!isBlockedSensitive || hasPriorUserTurns) {
        upsertStoredSession(completedSession);
      }
    } catch (error) {
      console.error(error);
      const errMsg = {
        role: 'ai',
        content: "Sorry, I couldn't connect to the server. Make sure the FastAPI backend is running.",
      };
      setActiveSession((prev) => ({
        ...prev,
        messages: [...prev.messages, errMsg],
        updatedAt: Date.now(),
      }));
    } finally {
      setIsLoading(false);
    }
  };

  const handleSend = async (e) => {
    e.preventDefault();
    await sendMessage(input);
  };

  const activeQuestionCount = countUserQuestions(messages);

  return (
    <div className={`app-shell ${isSidebarOpen ? 'sidebar-open' : 'sidebar-collapsed'}`}>
      <aside className="sidebar" aria-label="Recent Searches">
        <div className="sidebar-header">
          <div className="sidebar-title">
            <Clock size={18} color="#60a5fa" />
            <h2>Recent Searches</h2>
          </div>
          {sessions.length > 0 && (
            <button
              type="button"
              className="clear-history-btn"
              onClick={handleClearAllSessions}
              title="Clear all saved sessions"
            >
              <Trash2 size={14} />
              <span>Clear</span>
            </button>
          )}
        </div>

        <div className="sidebar-actions">
          <a
            href="#new-chat"
            className="new-chat-link"
            onClick={(e) => {
              e.preventDefault();
              handleNewChat();
            }}
            aria-disabled={isLoading}
          >
            <Plus size={16} />
            <span>New Chat</span>
          </a>
        </div>

        <div className="sidebar-content">
          {sessions.length === 0 ? (
            <div className="sidebar-empty">
              <MessageSquare size={24} />
              <p>No recent sessions yet.</p>
              <span>Your chat sessions will be saved here so you can revisit or continue them.</span>
            </div>
          ) : (
            <ul className="recent-list">
              {sessions.map((session) => {
                const isActive = session.id === activeSession.id;
                const qCount = countUserQuestions(session.messages);
                return (
                  <li key={session.id} className="recent-item-wrapper">
                    <button
                      type="button"
                      className={`recent-item${isActive ? ' active' : ''}`}
                      onClick={() => handleSelectSession(session)}
                      disabled={isLoading}
                      title={session.title}
                    >
                      <MessageSquare size={14} className="recent-item-icon" />
                      <div className="recent-item-text">
                        <span className="recent-query">{session.title}</span>
                        <span className="recent-time">
                          {qCount} {qCount === 1 ? 'question' : 'questions'} ·{' '}
                          {formatTimestamp(session.updatedAt)}
                        </span>
                      </div>
                    </button>
                    <button
                      type="button"
                      className="recent-delete-btn"
                      onClick={(e) => handleRemoveSession(e, session.id)}
                      aria-label={`Remove session "${session.title}"`}
                      title="Remove session"
                    >
                      <X size={14} />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </aside>

      <main className="chat-container">
        <div className="chat-header">
          <div className="chat-header-left">
            <button
              type="button"
              className="sidebar-toggle-btn"
              onClick={() => setIsSidebarOpen((prev) => !prev)}
              aria-label={isSidebarOpen ? 'Hide recent searches' : 'Show recent searches'}
              title={isSidebarOpen ? 'Hide recent searches' : 'Show recent searches'}
            >
              <PanelLeft size={18} />
            </button>
            <Store size={24} color="#60a5fa" />
            <div className="chat-header-titles">
              <h1>Retail Inventory AI</h1>
              <span className="session-subtitle" title={`Session ID: ${activeSession.id}`}>
                {activeQuestionCount > 0
                  ? `${activeSession.title}`
                  : 'New session · Context active'}
              </span>
            </div>
          </div>

          <a
            href="#new-chat"
            className="header-new-chat-link"
            onClick={(e) => {
              e.preventDefault();
              handleNewChat();
            }}
          >
            <Plus size={15} />
            <span>New Chat</span>
          </a>
        </div>

        <div className="chat-messages">
          {messages.map((msg, idx) => (
            <div key={idx} className={`message ${msg.role}${msg.guardrail ? ' guardrail' : ''}`}>
              {msg.guardrail && (
                <div className="guardrail-badge">
                  <ShieldAlert size={14} />
                  <span>Guardrail Notice</span>
                </div>
              )}
              {msg.content}
            </div>
          ))}
          {isLoading && (
            <div className="loading-dots">
              <div className="dot"></div>
              <div className="dot"></div>
              <div className="dot"></div>
            </div>
          )}
          <div ref={messagesEndRef} />
        </div>

        <form className="chat-input-area" onSubmit={handleSend}>
          <div className="chat-input-wrapper">
            <input
              ref={inputRef}
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              maxLength={MAX_MESSAGE_LENGTH}
              placeholder="Ask about TVs, laptops, policies, or follow up on this session..."
              disabled={isLoading}
            />
            {input.length >= 400 && (
              <span className={`char-counter ${input.length >= MAX_MESSAGE_LENGTH ? 'limit' : ''}`}>
                {input.length}/{MAX_MESSAGE_LENGTH}
              </span>
            )}
          </div>
          <button type="submit" disabled={!input.trim() || isLoading}>
            <Send size={18} />
          </button>
        </form>
      </main>
    </div>
  );
}

export default App;
