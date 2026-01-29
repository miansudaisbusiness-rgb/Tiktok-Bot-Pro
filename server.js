const express = require('express');
const cors = require('cors');
const { chromium } = require('playwright');
const app = express();
const path = require('path');
const fs = require('fs');

app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// Bot sessions storage
const sessions = new Map();
const USER_DATA_DIR = path.join(__dirname, 'user_data');

// Ensure user data dir exists
if (!fs.existsSync(USER_DATA_DIR)) {
    fs.mkdirSync(USER_DATA_DIR);
}

// TikTok Bot Class
class TikTokBot {
    constructor(sessionId) {
        this.sessionId = sessionId;
        this.isRunning = false;
        this.stats = {
            followed: 0,
            failed: 0,
            skipped: 0,
            startTime: null
        };
        this.logs = [];
        this.browserContext = null;
        this.page = null;
    }

    addLog(message, type = 'info') {
        const log = {
            time: new Date().toLocaleTimeString(),
            message,
            type
        };
        this.logs.push(log);
        return log;
    }

    async startBot(options) {
        this.isRunning = true;
        this.stats = {
            followed: 0,
            failed: 0,
            skipped: 0,
            startTime: new Date()
        };

        try {
            this.addLog('Launching browser with persistent session...', 'info');

            // Launch Persistent Context
            if (!this.browserContext) {
                this.browserContext = await chromium.launchPersistentContext(USER_DATA_DIR, {
                    headless: false,
                    channel: 'chrome',
                    args: [
                        '--no-sandbox',
                        '--disable-setuid-sandbox',
                        '--disable-blink-features=AutomationControlled',
                        '--start-maximized'
                    ],
                    viewport: null,
                    userAgent: options.userAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
                });
            }

            const pages = this.browserContext.pages();
            this.page = pages.length > 0 ? pages[0] : await this.browserContext.newPage();

            this.addLog('Browser opened. Checking login status...', 'info');

            // Navigate to Home to check login
            await this.page.goto('https://www.tiktok.com', { timeout: 60000 });

            const isLoggedIn = await this.checkLogin(this.page);

            if (!isLoggedIn) {
                this.addLog('⚠️ Not logged in! Please log in manually in the browser window.', 'warning');
                this.addLog('Waiting for you to log in...', 'info');
                await this.waitForLogin(this.page);
            } else {
                this.addLog('✅ Login session detected!', 'success');
            }

            if (!this.isRunning) return { success: false, message: 'Bot stopped' };

            this.addLog(`Navigating to target: @${options.username}`, 'info');
            try {
                // Use domcontentloaded instead of networkidle which is flaky on TikTok
                await this.page.goto(`https://www.tiktok.com/@${options.username}`, { timeout: 60000, waitUntil: 'domcontentloaded' });
            } catch (navError) {
                this.addLog(`Navigation warning: ${navError.message}`, 'warning');
            }

            // Wait for profile container to be safe
            try {
                await this.page.waitForSelector('[data-e2e="user-post-item"]', { timeout: 5000 });
            } catch (e) { }

            // Determine which list to follow
            const listType = options.followFollowing && !options.followFollowers ? 'following' : 'followers';
            this.addLog(`Opening ${listType} list...`, 'info');

            // Click the list to open modal
            let listOpened = false;

            // Strategy 1: Data-e2e selector (Most reliable)
            if (!listOpened) {
                try {
                    const testId = listType === 'following' ? 'following-count' : 'followers-count';
                    await this.page.waitForSelector(`[data-e2e="${testId}"]`, { timeout: 5000 });
                    await this.page.click(`[data-e2e="${testId}"]`);
                    listOpened = true;
                } catch (e) { /* try next */ }
            }

            // Strategy 2: Href matching
            if (!listOpened) {
                try {
                    await this.page.click(`a[href*="/${listType}"]`, { timeout: 3000 });
                    listOpened = true;
                } catch (e) { /* try next */ }
            }

            if (!listOpened) {
                this.addLog(`Could not open ${listType} list. Profile might be private.`, 'error');
                return { success: false, error: 'List not found' };
            }

            // Wait for modal or new page content
            const modalSelector = 'div[role="dialog"], #tux-portal-container';
            let containerSelector = modalSelector;
            let isModal = true;

            try {
                // Try to find modal first
                await this.page.waitForSelector(modalSelector, { state: 'visible', timeout: 8000 });
                this.addLog('Followers list opened (Modal Mode)', 'success');
            } catch (e) {
                // If no modal, check if URL changed to /followers (Full Page Mode)
                if (this.page.url().includes(listType)) {
                    this.addLog('Followers list opened (Full Page Mode)', 'success');
                    containerSelector = '[data-e2e="user-post-item-list"], [data-e2e="user-list-item"]'; // Fallback for full page
                    isModal = false;
                } else {
                    this.addLog('Followers list modal not detected. Trying fallback...', 'warning');
                    // It might be open but with a weird selector, let's try to just look for Follow buttons globally if we think we opened it
                    containerSelector = 'body';
                }
            }

            this.addLog('Starting tracking engine...', 'success');

            // MAIN LOOP
            let consecutiveFailures = 0;

            while (this.isRunning && this.stats.followed < options.maxFollows) {
                // Find all "Follow" buttons
                // Selector strategy: Look for buttons that specifically contain "Follow" text
                // excluding "Following", "Requested", "Friends"

                // Broaden search to include divs that act as buttons
                const buttons = await this.page.$$(`${modalSelector} button, ${modalSelector} div[role="button"]`);
                let foundButtons = [];

                this.addLog(`Found ${buttons.length} potential buttons in modal`, 'info');

                for (const btn of buttons) {
                    const text = (await btn.innerText()).trim();
                    // Log the first few buttons to debug
                    // console.log(`Debug Button Text: ${text}`);

                    // Relaxed match: Check if text includes Follow (case insensitive)
                    // But exclude "Following", "Friends", "Message", "Requested"
                    const t = text.toLowerCase();
                    if ((t === 'follow' || t === 'follow back') && !t.includes('following')) {
                        foundButtons.push(btn);
                    }
                }

                this.addLog(`Identified ${foundButtons.length} clickable 'Follow' buttons`, 'info');

                let actionTakenInThisPass = false;

                for (const btn of foundButtons) {
                    if (!this.isRunning) break;
                    if (this.stats.followed >= options.maxFollows) break;

                    try {
                        // Check if visible
                        if (!(await btn.isVisible())) continue;

                        // Scroll into view
                        await btn.scrollIntoViewIfNeeded();

                        // Random delay before action
                        const delay = options.randomDelays
                            ? Math.floor(Math.random() * (options.delay || 3000)) + 2000
                            : options.delay || 2000;

                        await this.page.waitForTimeout(delay);

                        // Click Logic with Verification
                        if (this.isRunning) {
                            // Double check text before clicking
                            let currentText = (await btn.innerText()).trim().toLowerCase();
                            if (currentText !== 'follow' && currentText !== 'follow back') {
                                this.addLog(`Skipping button, text changed to: ${currentText}`, 'warning');
                                continue;
                            }

                            // Attempt 1: Standard Click
                            try {
                                await btn.click({ timeout: 2000 });
                            } catch (clickErr) {
                                // Ignore timeout, try force click next
                            }

                            // Verification: Wait a bit and check text
                            await this.page.waitForTimeout(1000);

                            let afterClickText = (await btn.innerText()).trim().toLowerCase();

                            // If text hasn't changed, Try Force Click (JS Click)
                            if (afterClickText === 'follow' || afterClickText === 'follow back') {
                                this.addLog('Standard click failed. Trying Force Click...', 'warning');
                                await btn.evaluate(b => b.click());
                                await this.page.waitForTimeout(1000);
                                afterClickText = (await btn.innerText()).trim().toLowerCase();
                            }

                            // Final Verification
                            if (afterClickText !== 'follow' && afterClickText !== 'follow back') {
                                this.stats.followed++;
                                this.addLog(`Followed user #${this.stats.followed}`, 'success');
                                actionTakenInThisPass = true;
                                consecutiveFailures = 0;
                            } else {
                                this.addLog('Failed to follow user (Click verification failed)', 'error');
                            }
                        }

                    } catch (e) {
                        this.addLog(`Error processing button: ${e.message}`, 'error');
                    }
                }

                if (!this.isRunning || this.stats.followed >= options.maxFollows) break;

                // Scroll logic
                if (isModal) {
                    await this.scrollModal(modalSelector);
                } else {
                    // Window scroll for full page
                    await this.page.evaluate(() => window.scrollBy(0, window.innerHeight));
                }

                await this.page.waitForTimeout(2000);

                if (!actionTakenInThisPass) {
                    consecutiveFailures++;
                    if (consecutiveFailures > 5) {
                        this.addLog('No new users found to follow after scrolling.', 'warning');
                        // Try deeper scroll
                        await this.page.evaluate(() => window.scrollBy(0, 1000));
                        if (consecutiveFailures > 8) break;
                    }
                }
            }

            this.addLog(`Task Complete! Followed: ${this.stats.followed}`, 'success');
            return { success: true };

        } catch (error) {
            this.addLog(`Error: ${error.message}`, 'error');
            this.isRunning = false;
            return { success: false, error: error.message };
        }
    }

    async scrollModal(modalSelector) {
        try {
            // Find the last item in the list to scroll to it
            // This is a generic way to scroll infinite lists
            const lastItem = await this.page.$(`${modalSelector} li:last-child`);
            if (lastItem) {
                await lastItem.scrollIntoViewIfNeeded();
            } else {
                // Fallback: try to execute script on the scrollable container
                // We find a div with significant height inside the dialog
                const scrollableDiv = await this.page.$(`${modalSelector} div[style*="overflow"]`);
                if (scrollableDiv) {
                    await scrollableDiv.evaluate(node => node.scrollTop = node.scrollHeight);
                }
            }
        } catch (e) {
            // ignore
        }
    }

    async checkLogin(page) {
        // Try to find common elements that appear only when logged in
        try {
            // "Upload" button or User Avatar usually exists when logged in
            // Login button usually exists when logged out
            const loginButton = await page.$('a[href="/login"], button:has-text("Log in")');
            if (loginButton) return false;

            // If no login button, check for avatar or specific logged-in elements
            // This is a heuristic
            return true;
        } catch (e) {
            return false;
        }
    }

    async waitForLogin(page) {
        let attempts = 0;
        while (this.isRunning) {
            attempts++;
            const loggedIn = await this.checkLogin(page);
            if (loggedIn) {
                this.addLog('✅ Login detected! Resuming bot...', 'success');
                return true;
            }

            if (attempts % 10 === 0) {
                this.addLog('Still waiting for login... (Interact with the browser)', 'warning');
            }

            // Wait 2 seconds between checks
            await new Promise(r => setTimeout(r, 2000));
        }
        return false;
    }

    async stopBot() {
        this.isRunning = false;
        this.addLog('Bot stopped', 'warning');
        if (this.browserContext) {
            // We usually don't close persistent context to keep it open for user, 
            // but if "Stop" is clicked, maybe we should just stop the logic and keep browser?
            // For now, let's close it to be safe/clean, or just disconnect.
            try {
                await this.browserContext.close();
            } catch (e) { console.error(e); }
            this.browserContext = null;
        }
    }

    getStats() {
        return {
            ...this.stats,
            runningTime: this.stats.startTime ?
                Math.floor((new Date() - this.stats.startTime) / 1000) : 0,
            successRate: this.stats.followed > 0 ?
                Math.round((this.stats.followed / (this.stats.followed + this.stats.failed)) * 100) : 0
        };
    }
}

// API Routes
app.post('/api/start-bot', async (req, res) => {
    // If a bot is already running, don't start a new one, or stop the old one
    // For single user demo, we can just have one active bot
    const { username, delay, maxFollows, options } = req.body;
    const sessionId = Date.now().toString();

    // Check if any bot is running
    for (const [id, session] of sessions) {
        if (session.isRunning) {
            await session.stopBot();
            sessions.delete(id);
        }
    }

    const bot = new TikTokBot(sessionId);
    sessions.set(sessionId, bot);

    // Start bot in background
    bot.startBot({
        username,
        delay: parseInt(delay) * 1000,
        maxFollows: parseInt(maxFollows),
        ...options
    });

    res.json({
        success: true,
        sessionId,
        message: 'Bot started successfully'
    });
});

app.post('/api/stop-bot', async (req, res) => {
    const { sessionId } = req.body;
    const bot = sessions.get(sessionId);

    if (bot) {
        await bot.stopBot();
        res.json({ success: true, message: 'Bot stopped' });
    } else {
        res.status(404).json({ success: false, message: 'Session not found' });
    }
});

app.get('/api/bot-status/:sessionId', (req, res) => {
    const bot = sessions.get(req.params.sessionId);

    if (bot) {
        res.json({
            success: true,
            isRunning: bot.isRunning,
            stats: bot.getStats(),
            logs: bot.logs.slice(-20) // Last 20 logs
        });
    } else {
        res.status(404).json({ success: false, message: 'Session not found' });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`🚀 Server running on port ${PORT}`);
    console.log(`📱 Open http://localhost:${PORT}`);
});
