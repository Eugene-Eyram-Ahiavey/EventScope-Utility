// Content script for LinkedIn search results scraping
console.log('EventScope LinkedIn scraper content script loaded');

class LinkedInScraper {
  constructor() {
    this.scrollCount = 0;
    this.maxScrolls = 10;
    this.scrollDelay = 2000; // 2 seconds between scrolls (if used)
    this.extractedData = [];
    this.isScrapingActive = false;
  }

  // Check if we're on a LinkedIn search results page or feed page
  isLinkedInSearchPage() {
    return window.location.href.includes('linkedin.com/search/results');
  }

  // Check if we're on a LinkedIn feed page
  isLinkedInFeedPage() {
    return window.location.href.includes('linkedin.com/feed') ||
           window.location.pathname === '/feed/' ||
           (window.location.href.includes('linkedin.com') && document.querySelector('div.feed-shared-update-v2'));
  }

  // Wait for elements to load after scrolling
  async waitForContent(selector, timeout = 5000) {
    return new Promise((resolve) => {
      const startTime = Date.now();
      const checkForElement = () => {
        const elements = document.querySelectorAll(selector);
        if (elements.length > 0 || Date.now() - startTime > timeout) {
          resolve(elements);
        } else {
          setTimeout(checkForElement, 100);
        }
      };
      checkForElement();
    });
  }

  // Parse keywords from LinkedIn search URL (e.g., ?keywords=software%20engineer)
  getSearchKeywords() {
    try {
      const url = new URL(window.location.href);
      const kw = url.searchParams.get('keywords');
      return kw ? kw.trim() : '';
    } catch (e) {
      return '';
    }
  }

  // Check whether any keyword term appears in provided text
  matchesKeywords(text, keywords) {
    if (!keywords) return true;
    if (!text) return false;
    const terms = keywords
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const haystack = text.toLowerCase();
    return terms.some(t => haystack.includes(t));
  }

  // ---------- Robust extraction helpers ----------
  // Return the longest visible text inside element (ignores tiny strings)
  getLongestText(element, minLength = 30) {
    try {
      const candidates = Array.from(element.querySelectorAll('[dir="ltr"], p, span, div'))
        .map(el => el.textContent?.trim() || '')
        .filter(t => t.length >= minLength)
        .sort((a,b) => b.length - a.length);
      return candidates.length ? candidates[0] : '';
    } catch (e) {
      return '';
    }
  }

  // Find first anchor that looks like a profile link (/in/)
  findProfileAnchor(element) {
    try {
      // prefer anchors inside the element that have /in/ or /profile
      const anchors = Array.from(element.querySelectorAll('a[href]'));
      const profile = anchors.find(a => /\/in\/|\/profile\/|\/pub\//i.test(a.getAttribute('href')));
      return profile || null;
    } catch (e) {
      return null;
    }
  }

  // Return array of image srcs excluding tiny icons and data: URIs
  getImageSources(element) {
    try {
      return Array.from(element.querySelectorAll('img'))
        .map(img => img.src)
        .filter(src => src && !src.startsWith('data:') && src.length > 20); // ignore small icons / base64 badge images
    } catch (e) {
      return [];
    }
  }

  // Parse counts robustly (e.g., "1.2K", "3,456")
  parseCount(text) {
    if (!text) return 0;
    const cleaned = text.replace(/[, ]+/g, '').replace(/[^0-9KMk.m]/g, '');
    if (!cleaned) return 0;
    // handle K/M
    const lower = cleaned.toLowerCase();
    if (lower.includes('k')) {
      return Math.round(parseFloat(lower.replace('k','')) * 1000);
    }
    if (lower.includes('m')) {
      return Math.round(parseFloat(lower.replace('m','')) * 1000000);
    }
    const n = parseInt(cleaned, 10);
    return isNaN(n) ? 0 : n;
  }

  // ---------- Extraction for search results (profiles / entity results) ----------
  extractSingleResult(element, index) {
    const result = {
      id: `linkedin_search_${Date.now()}_${index}`,
      platform: 'linkedin',
      extractedAt: new Date().toISOString(),
    };

    try {
      // NAME: try profile anchor text, then headings, then longest text in the block
      const profileAnchor = this.findProfileAnchor(element);
      if (profileAnchor && profileAnchor.textContent?.trim()) {
        result.name = profileAnchor.textContent.trim();
        result.profileUrl = profileAnchor.href;
      } else {
        // fallback to some heading-like text
        const heading = element.querySelector('h3, h2, .actor-name, .entity-result__title-text');
        if (heading && heading.textContent.trim()) {
          result.name = heading.textContent.trim();
        } else {
          // as last resort use longest text
          result.name = this.getLongestText(element, 10) || 'Unknown';
        }
      }

      // DESCRIPTION / SUBTITLE: longest block after name
      result.description = this.getLongestText(element, 30);

      // LOCATION: look for common location labels or small text under headings
      const locCandidate = element.querySelector('.subline-level-2, .entity-result__secondary-subtitle, .search-result__info .subline-level-2');
      if (locCandidate && locCandidate.textContent.trim()) {
        result.location = locCandidate.textContent.trim();
      } else {
        // attempt extracting a short piece that looks like a location (comma separated and short)
        const fallback = this.getLongestText(element, 20);
        if (fallback && fallback.length < 60) result.location = fallback;
      }

      // IMAGE
      const imgs = this.getImageSources(element);
      if (imgs.length) result.imageUrl = imgs[0];

      // Only return if we have a name or description
      return (result.name || result.description) ? result : null;
    } catch (error) {
      console.error('Error extracting single search result:', error);
      return null;
    }
  }

  // ---------- Extraction for feed posts ----------
  extractSingleFeedPost(element, index) {
    const post = {
      id: `feed_post_${Date.now()}_${index}`,
      type: 'feed_post',
      platform: 'linkedin',
      extractedAt: new Date().toISOString()
    };

    try {
      // URN / post identifier (if present)
      const urn = element.getAttribute('data-urn') || element.getAttribute('data-li-urn');
      if (urn) {
        post.urn = urn;
        // build a best-effort post URL if urn looks like activity
        if (urn.includes('activity') || urn.includes('urn:li:activity')) {
          // strip surrounding urn if needed
          const cleaned = urn.replace(/^urn:li:/, '');
          post.postUrl = `https://www.linkedin.com/feed/update/${cleaned}`;
        } else {
          post.postUrl = `https://www.linkedin.com/feed/update/${urn}`;
        }
      } else {
        // fallback: attempt to find a permalink anchor inside the element
        const permLink = Array.from(element.querySelectorAll('a[href*="/feed/update/"], a[href*="/posts/"], a[href*="/activity/"]')).find(a => a.href);
        if (permLink) post.postUrl = permLink.href;
      }

      // Author and author profile
      const authorAnchor = this.findProfileAnchor(element);
      if (authorAnchor) {
        post.author = authorAnchor.textContent?.trim() || '';
        post.authorUrl = authorAnchor.href;
      } else {
        // fallback: try to find likely author text near top
        const topText = this.getLongestText(element, 8);
        post.author = topText.split('\n')[0] || '';
      }

      // Full text (choose the longest candidate)
      post.description = this.getLongestText(element, 30);

      // Images
      const images = this.getImageSources(element);
      if (images.length) post.images = images;

      // Social counts (try to find counts anywhere inside the post)
      const likeEl = element.querySelector('[aria-label*="like"], [data-test-like-count], .social-details-social-counts__reactions-count, .react-count__count');
      const commentEl = element.querySelector('[aria-label*="comment"], .social-details-social-counts__comments, .comment-count__count');
      const shareEl = element.querySelector('[aria-label*="share"], .social-details-social-counts__shares, .share-count__count');

      post.likes = likeEl ? this.parseCount(likeEl.textContent) : 0;
      post.comments = commentEl ? this.parseCount(commentEl.textContent) : 0;
      post.reposts = shareEl ? this.parseCount(shareEl.textContent) : 0;

      // Only return if we have either an author or description
      return (post.author || post.description) ? post : null;
    } catch (error) {
      console.error('Error extracting feed post:', error);
      return null;
    }
  }

  // Extract data from LinkedIn search results (whole page)
  extractSearchResults() {
    const results = [];

    console.log('=== Starting LinkedIn Search Results Extraction ===');
    console.log('Current URL:', window.location.href);
    console.log('Page title:', document.title);

    // Try a set of container selectors that generally wrap search results
    let resultElements = document.querySelectorAll('.reusable-search__result-container, .search-result, .entity-result, [data-view-name="search-entity-result"]');

    if (!resultElements || resultElements.length === 0) {
      // fallback: try to match results by looking for items that have a profile anchor inside
      resultElements = Array.from(document.querySelectorAll('div, li, article'))
        .filter(el => !!el.querySelector && !!el.querySelector('a[href*="/in/"]'));
    }

    resultElements = Array.from(resultElements);

    if (resultElements.length === 0) {
      console.log('❌ No search results found with initial heuristics');
      return results;
    }

    console.log(`✅ Found ${resultElements.length} potential search result items`);

    resultElements.forEach((element, index) => {
      try {
        const r = this.extractSingleResult(element, index);
        if (r) {
          results.push(r);
        }
      } catch (error) {
        console.error('Error processing search element:', error);
      }
    });

    console.log(`=== Search Extraction Complete: ${results.length} search results total ===`);
    return results;
  }

  // Extract LinkedIn feed posts (whole page)
  extractFeedPosts() {
    const results = [];
    const keywords = this.getSearchKeywords();

    console.log('=== Starting LinkedIn Feed Post Extraction ===');
    console.log('Current URL:', window.location.href);
    console.log('Page title:', document.title);

    // Primary candidate selector for posts
    let postElements = Array.from(document.querySelectorAll('article, div.feed-shared-update-v2, [data-urn^="urn:li:activity:"]'));

    if (postElements.length === 0) {
      // fallback: broader search
      postElements = Array.from(document.querySelectorAll('li, div, article'))
        .filter(el => !!el.querySelector && (el.querySelector('[data-urn^="urn:li:activity:"]') || el.querySelector('a[href*="/in/"]')));
    }

    console.log(`Found ${postElements.length} potential post elements`);

    postElements.forEach((element, index) => {
      try {
        const post = this.extractSingleFeedPost(element, index);

        // Skip if extraction failed or no valid permalink
        if (!post || !post.postUrl) return;

        // Filter by keywords from the search query (author or body)
        const text = `${post.author || ''} ${post.description || ''}`;
        if (!this.matchesKeywords(text, keywords)) return;

        results.push(post);
      } catch (error) {
        console.error('Error processing feed element:', error);
      }
    });

    console.log(`=== Extraction Complete: ${results.length} feed posts total ===`);
    return results;
  }

  // Fallback extraction method - tries to extract any visible content for debugging
  extractFallbackContent() {
    console.log('=== Starting Fallback Content Extraction ===');
    const results = [];

    // Try to find any elements with text content that might be LinkedIn posts or profiles
    const fallbackSelectors = [
      '[data-urn*="activity"]',
      '[data-urn*="profile"]',
      '.feed-shared-update-v2',
      '.entity-result',
      '.artdeco-card',
      'article',
      '[role="article"]',
      '.update-components-text',
      '.feed-shared-text'
    ];

    for (const selector of fallbackSelectors) {
      const elements = document.querySelectorAll(selector);
      console.log(`Fallback selector "${selector}" found:`, elements.length, 'elements');

      if (elements.length > 0) {
        Array.from(elements).slice(0, 5).forEach((element, index) => {
          try {
            const text = element.textContent?.trim() || '';
            if (text && text.length > 20) {
              results.push({
                id: `fallback_${Date.now()}_${index}`,
                type: 'fallback',
                name: 'Fallback Content',
                author: 'Debug Extract',
                description: text.substring(0, 200) + (text.length > 200 ? '...' : ''),
                extractedAt: new Date().toISOString(),
                selector: selector,
                element_tag: element.tagName,
                element_classes: element.className
              });
            }
          } catch (error) {
            console.error('Error in fallback extraction:', error);
          }
        });

        if (results.length > 0) {
          console.log(`✅ Fallback extraction successful with selector: ${selector}`);
          break; // Stop after finding content with first working selector
        }
      }
    }

    console.log(`=== Fallback Complete: ${results.length} items extracted ===`);
    return results;
  }

  // Perform auto-scrolling (kept but optional; use existing scroll if you already have it)
  async autoScroll() {
    console.log(`Starting scroll ${this.scrollCount + 1}/${this.maxScrolls}`);
    const beforeHeight = document.body.scrollHeight;

    window.scrollTo({
      top: document.body.scrollHeight,
      behavior: 'smooth'
    });

    await new Promise(resolve => setTimeout(resolve, this.scrollDelay));

    const afterHeight = document.body.scrollHeight;
    const newContentLoaded = afterHeight > beforeHeight;

    console.log(`Scroll ${this.scrollCount + 1} complete. New content loaded: ${newContentLoaded}`);

    this.scrollCount++;

    if (this.scrollCount < this.maxScrolls && newContentLoaded) {
      return this.autoScroll();
    } else {
      console.log('Scrolling complete');
      return true;
    }
  }

  // Main scraping function
  async startScraping() {
    if (this.isScrapingActive) {
      console.log('Scraping already in progress');
      return;
    }

    const isSearchPage = this.isLinkedInSearchPage();
    const isFeedPage = this.isLinkedInFeedPage();

    if (!isSearchPage && !isFeedPage) {
      console.log('Not on a LinkedIn search results or feed page');
      return;
    }

    const pageType = isSearchPage ? 'search results' : 'feed';
    console.log(`Starting LinkedIn ${pageType} scraping process...`);
    this.isScrapingActive = true;
    this.scrollCount = 0;

    try {
      if (isSearchPage) {
        // Wait for results container to appear
        await this.waitForContent('.search-results-container, .reusable-search__result-container');

        // You may already have external scroll logic; if so, you can skip calling autoScroll() here.
        // await this.autoScroll(); // uncomment if you want the scraper to do scrolling

        // Extract results after page has loaded and scrolled
        const finalResults = this.extractSearchResults();
        console.log(`Final extraction: ${finalResults.length} search results`);

        // If no results found, try a fallback extraction for debug
        let fallbackResults = [];
        if (finalResults.length === 0) {
          console.log('No search results found with standard heuristics, trying fallback...');
          fallbackResults = this.extractFallbackContent();
        }

        const resultsToSend = finalResults.length > 0 ? finalResults : fallbackResults;

        // DEBUG: print results in console for visibility
        console.log('SCRAPED POSTS >>>', resultsToSend);

        // Send results to background script (preserve contract)
        chrome.runtime.sendMessage({
          type: 'SCRAPING_COMPLETE',
          data: {
            results: resultsToSend,
            totalCount: resultsToSend.length,
            scrollsPerformed: this.scrollCount,
            pageUrl: window.location.href,
            scrapedAt: new Date().toISOString(),
            contentType: finalResults.length > 0 ? 'search_results' : 'fallback_content'
          }
        }, (response) => {
          if (response) {
            console.log('Search data sent successfully:', response);
          }
        });

      } else if (isFeedPage) {
        // Wait for feed to appear
        await this.waitForContent('.feed-shared-update-v2, div[data-view-name="feed-full-update"], article');

        // If you already have scroll code elsewhere, you can use that instead.
        // await this.autoScroll(); // optional

        const finalPosts = this.extractFeedPosts();
        console.log(`Final extraction: ${finalPosts.length} feed posts`);

        let fallbackResults = [];
        if (finalPosts.length === 0) {
          console.log('No posts found with standard heuristics, trying fallback...');
          fallbackResults = this.extractFallbackContent();
        }

        const resultsToSend = finalPosts.length > 0 ? finalPosts : fallbackResults;

        // DEBUG: print results in console for visibility
        console.log('SCRAPED POSTS >>>', resultsToSend);

        // Send posts to background script
        chrome.runtime.sendMessage({
          type: 'SCRAPING_COMPLETE',
          data: {
            results: resultsToSend,
            totalCount: resultsToSend.length,
            scrollsPerformed: this.scrollCount,
            pageUrl: window.location.href,
            scrapedAt: new Date().toISOString(),
            contentType: finalPosts.length > 0 ? 'feed_posts' : 'fallback_content'
          }
        }, (response) => {
          if (response) {
            console.log('Feed data sent successfully:', response);
          }
        });
      }

      this.isScrapingActive = false;
      console.log('Scraping process completed');

    } catch (error) {
      console.error('Error during scraping process:', error);
      this.isScrapingActive = false;
    }
  }
}

// Initialize scraper
const scraper = new LinkedInScraper();

// Listen for messages from background script
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  console.log('Content script received message:', message);

  if (message.type === 'INITIATE_SCRAPING' || message.type === 'START_SCRAPING') {
    // Start scraping when asked by popup/background
    scraper.startScraping();
    sendResponse({ success: true });
  }
});

// Auto-detect and show scraping option when on LinkedIn pages (keeps your small indicator)
const isSearchPage = scraper.isLinkedInSearchPage();
const isFeedPage = scraper.isLinkedInFeedPage();

if (isSearchPage || isFeedPage) {
  const pageType = isSearchPage ? 'search results' : 'feed posts';
  console.log(`LinkedIn ${pageType} page detected. Ready to scrape.`);

  // Add a visual indicator that the extension is ready
  const indicator = document.createElement('div');
  indicator.id = 'eventscope-indicator';
  indicator.innerHTML = `
    <div style="
      position: fixed;
      top: 20px;
      right: 20px;
      background: #0077b5;
      color: white;
      padding: 10px 15px;
      border-radius: 5px;
      z-index: 10000;
      font-family: Arial, sans-serif;
      font-size: 12px;
      box-shadow: 0 2px 10px rgba(0,0,0,0.3);
      cursor: pointer;
    ">
      🔍 EventScope Ready - ${pageType} detected
    </div>
  `;

  document.body.appendChild(indicator);

  // Remove indicator after 5 seconds
  setTimeout(() => {
    const element = document.getElementById('eventscope-indicator');
    if (element) element.remove();
  }, 5000);
}