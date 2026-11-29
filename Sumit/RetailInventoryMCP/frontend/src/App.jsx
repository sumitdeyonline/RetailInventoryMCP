import React, { useState, useRef, useEffect } from 'react';
import { Send, Store, Clock, Search, Trash2, X, PanelLeft, ShieldAlert } from 'lucide-react';
import './index.css';

const RECENT_SEARCHES_KEY = 'retail_inventory_recent_searches';
const MAX_RECENT_SEARCHES = 20;
const MAX_MESSAGE_LENGTH = 500;
const BLOCKED_HISTORY_CATEGORIES = new Set(['pii_or_secret', 'prompt_injection']);

function loadRecentSearches() {
  try {
    const raw = localStorage.getItem(RECENT_SEARCHES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item) => item && typeof item.query === 'string' && item.query.trim().length > 0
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

function App() {
  const [messages, setMessages] = useState([
    { role: 'ai', content: "Hello! I'm your Retail Inventory Assistant. How can I help you check stock or find products today?" }
  ]);
  const [input, setInput] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [recentSearches, setRecentSearches] = useState(loadRecentSearches);
  const [isSidebarOpen, setIsSidebarOpen] = useState(true);
  const messagesEndRef = useRef(null);

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  };

  useEffect(() => {
    scrollToBottom();
  }, [messages, isLoading]);

  useEffect(() => {
    try {
      localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(recentSearches));
    } catch {
      // Ignore storage errors (e.g., private browsing quota)
    }
  }, [recentSearches]);

  const recordRecentSearch = (query) => {
    const normalized = query.trim();
    if (!normalized) return;

    setRecentSearches((prev) => {
      const filtered = prev.filter(
        (item) => item.query.toLowerCase() !== normalized.toLowerCase()
      );
      return [
        { id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, query: normalized, timestamp: Date.now() },
        ...filtered,
      ].slice(0, MAX_RECENT_SEARCHES);
    });
  };

  const removeRecentSearch = (e, id) => {
    e.stopPropagation();
    setRecentSearches((prev) => prev.filter((item) => item.id !== id));
  };

  const clearRecentSearches = () => {
    setRecentSearches([]);
  };

  const sendMessage = async (rawMessage) => {
    const userMessage = rawMessage.trim();
    if (!userMessage || isLoading) return;

    setInput('');
    setMessages((prev) => [...prev, { role: 'user', content: userMessage }]);
    setIsLoading(true);

    try {
      const apiUrl = import.meta.env.VITE_API_URL || '/api/chat';
      const headers = {
        'Content-Type': 'application/json',
      };
      if (import.meta.env.VITE_APP_API_KEY) {
        headers['X-API-Key'] = import.meta.env.VITE_APP_API_KEY;
      }

      const response = await fetch(apiUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ message: userMessage }),
      });

      if (response.status === 429) {
        const errData = await response.json().catch(() => ({}));
        setMessages((prev) => [
          ...prev,
          {
            role: 'ai',
            content: errData.detail || 'Too many requests. Please wait a moment before trying again.',
            guardrail: true,
          },
        ]);
        return;
      }

      if (!response.ok) {
        const errData = await response.json().catch(() => ({}));
        throw new Error(errData.detail || 'Failed to connect to backend');
      }

      const data = await response.json();
      if (!BLOCKED_HISTORY_CATEGORIES.has(data.guardrail_category)) {
        recordRecentSearch(userMessage);
      }

      setMessages((prev) => [
        ...prev,
        {
          role: 'ai',
          content: data.response,
          guardrail: Boolean(data.guardrail_triggered),
        },
      ]);
    } catch (error) {
      console.error(error);
      setMessages((prev) => [
        ...prev,
        {
          role: 'ai',
          content: "Sorry, I couldn't connect to the server. Make sure the FastAPI backend is running.",
        },
      ]);
    } finally {
      setIsLoading(false);
    }
  };

  const handleSend = async (e) => {
    e.preventDefault();
    await sendMessage(input);
  };

  const handleRecentClick = async (query) => {
    await sendMessage(query);
  };

  return (
    <div className={`app-shell ${isSidebarOpen ? 'sidebar-open' : 'sidebar-collapsed'}`}>
      <aside className="sidebar" aria-label="Recent Searches">
        <div className="sidebar-header">
          <div className="sidebar-title">
            <Clock size={18} color="#60a5fa" />
            <h2>Recent Searches</h2>
          </div>
          {recentSearches.length > 0 && (
            <button
              type="button"
              className="clear-history-btn"
              onClick={clearRecentSearches}
              title="Clear all recent searches"
            >
              <Trash2 size={14} />
              <span>Clear</span>
            </button>
          )}
        </div>

        <div className="sidebar-content">
          {recentSearches.length === 0 ? (
            <div className="sidebar-empty">
              <Search size={24} />
              <p>No recent searches yet.</p>
              <span>Your queries will be saved here for quick access.</span>
            </div>
          ) : (
            <ul className="recent-list">
              {recentSearches.map((item) => (
                <li key={item.id} className="recent-item-wrapper">
                  <button
                    type="button"
                    className="recent-item"
                    onClick={() => handleRecentClick(item.query)}
                    disabled={isLoading}
                    title={item.query}
                  >
                    <Search size={14} className="recent-item-icon" />
                    <div className="recent-item-text">
                      <span className="recent-query">{item.query}</span>
                      <span className="recent-time">{formatTimestamp(item.timestamp)}</span>
                    </div>
                  </button>
                  <button
                    type="button"
                    className="recent-delete-btn"
                    onClick={(e) => removeRecentSearch(e, item.id)}
                    aria-label={`Remove "${item.query}" from recent searches`}
                    title="Remove"
                  >
                    <X size={14} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </aside>

      <main className="chat-container">
        <div className="chat-header">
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
          <h1>Retail Inventory AI</h1>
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
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              maxLength={MAX_MESSAGE_LENGTH}
              placeholder="Ask about TVs, laptops, or specific product IDs..."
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
