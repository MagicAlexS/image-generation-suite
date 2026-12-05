import { eventSource, event_types } from '../../../../../script.js';
import { getContext } from '../../../../extensions.js';
import { regexFromString } from '../../../../utils.js';
import { getActiveProfile, getSettings, saveProfiles } from './profiles.js';
import { scanForTriggers, compileLoraDescriptions } from './lora.js';
import { processImageGeneration } from './insertion.js';
import { DEFAULT_SCENE_PROMPT, TAG_SCENE_PROMPT } from './promptTemplates.js';
import { tr } from './i18n.js';

/**
 * @type {Function|null} Stored reference to the prompt injection handler for cleanup.
 */
let promptInjectionHandler = null;

/**
 * @type {Function|null} Stored reference to the text completion injection handler for cleanup.
 */
let textCompletionInjectionHandler = null;

/**
 * Tag that marks where the injection belongs in a text completion prompt.
 * Text completion sends one flat prompt string, so position/role/depth
 * settings cannot be applied automatically. Instead, users can place this
 * tag anywhere in their prompt (e.g. in a Prompt Manager item) and the
 * injection content is substituted in at generation time. SillyTavern
 * leaves unknown {{...}} macros untouched, so the tag survives prompt
 * assembly. When no tag is present, the injection is appended to the end
 * of the prompt (legacy behavior).
 */
export const TEXT_COMPLETION_INJECTION_TAG = '{{igs_injection}}';

/**
 * Builds a case-insensitive regex matching the injection tag, escaped so
 * that regex metacharacters in the tag are treated literally.
 * @returns {RegExp} A new global regex (fresh instances avoid lastIndex bugs).
 */
function injectionTagRegex() {
    const escaped = TEXT_COMPLETION_INJECTION_TAG.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(escaped, 'gi');
}

/**
 * Checks whether a text completion prompt contains the injection tag.
 * @param {string} prompt - The final prompt string.
 * @returns {boolean} True when the tag is present (case-insensitive).
 */
export function hasInjectionTag(prompt) {
    return typeof prompt === 'string' && injectionTagRegex().test(prompt);
}

/**
 * Replaces every occurrence of the injection tag with the given content.
 * The replacement is applied through a function so that dollar signs in
 * the content are never interpreted as replacement patterns.
 * @param {string} prompt - The final prompt string.
 * @param {string} content - The injection content (empty string removes the tag).
 * @returns {string} The prompt with all tags resolved.
 */
export function resolveInjectionTag(prompt, content) {
    return prompt.replace(injectionTagRegex(), () => content);
}

/**
 * @type {Function|null} Stored reference to the message received handler for cleanup.
 */
let messageReceivedHandler = null;

/**
 * Maps a prompt position setting to the appropriate chat completion role.
 * @param {string} position - The position value (e.g. 'deep_system', 'deep_user', 'deep_assistant').
 * @returns {string} The corresponding role string.
 */
function getRoleFromPosition(position) {
    switch (position) {
        case 'deep_system':
            return 'system';
        case 'deep_user':
            return 'user';
        case 'deep_assistant':
            return 'assistant';
        default:
            return 'system';
    }
}

/**
 * Resolves a user-defined custom macro to its text substitution value.
 * @param {object} macro - The macro definition from profile.customMacros.
 * @returns {string} The resolved text value.
 */
function resolveCustomMacro(macro) {
    switch (macro.type) {
        case 'list': {
            const opt = macro.options && macro.options[macro.value];
            return (opt && typeof opt === 'object') ? (opt.text || '') : (opt || '');
        }
        case 'bool':
            return macro.value ? (macro.text || '') : '';
        case 'int':
        case 'float':
            return String(macro.value ?? 0);
        default:
            return '';
    }
}

/**
 * Checks and updates the per-profile frequency counter.
 * @param {object} profile - The active profile.
 * @returns {boolean} True when this generation should receive an injection.
 */
function shouldInjectThisGeneration(profile) {
    // Initialize counter if not present
    if (typeof profile.prompt.messageCounter === 'undefined') {
        profile.prompt.messageCounter = 0;
    }

    // Check frequency gating
    const frequency = profile.prompt.frequency || 1;
    profile.prompt.messageCounter++;

    if (profile.prompt.messageCounter < frequency) {
        // Not yet time to inject, save the updated counter
        saveProfiles();
        return false;
    }

    // Reset counter since we've reached the frequency threshold
    profile.prompt.messageCounter = 0;
    saveProfiles();
    return true;
}

/**
 * Builds the full injection text: template (with built-in macro fallbacks),
 * LoRA trigger descriptions, the selected character reference, and resolved
 * user-defined custom macros.
 * @param {object} profile - The active profile.
 * @returns {Promise<string>} The injection content.
 */
async function buildInjectionContent(profile) {
    const settings = getSettings();

    // Build injection content starting from the template
    let injectionContent = profile.prompt.template || '';
    // A user-owned profile may have no built-in macros. Applying scene
    // defaults should still produce usable instructions without changing
    // that profile's macro definitions or touching custom templates.
    if (profile.prompt.template === DEFAULT_SCENE_PROMPT || profile.prompt.template === TAG_SCENE_PROMPT) {
        const definedMacros = new Set((profile.customMacros || []).map(macro => macro.id));
        const fallbacks = {
            minwords: '120', maxwords: '500',
            perspective: '', camera: '', mood: '', focus: '', tone: '',
        };
        for (const [id, value] of Object.entries(fallbacks)) {
            if (!definedMacros.has(id)) {
                injectionContent = injectionContent.replaceAll(`{${id}}`, () => value);
            }
        }
    }

    // Scan for LoRA triggers in recent chat messages
    const context = getContext();
    const chat = context.chat || [];
    const loraDepth = (profile.loras && profile.loras.depth) ? profile.loras.depth : 5;
    const recentMessages = chat.slice(-loraDepth);
    const matches = await scanForTriggers(profile, recentMessages);

    // If LoRA matches found, append their descriptions
    if (matches.length > 0) {
        const loraDescriptions = compileLoraDescriptions(matches);
        if (loraDescriptions) {
            injectionContent += '\n' + loraDescriptions;
        }
    }

    // If a character is selected, append the character defining prompt
    const charProfileId = profile.activeCharacterProfileId;
    const charProfile = charProfileId && settings.characterProfiles?.[charProfileId];
    const characters = charProfile?.characters || [];
    if (profile.activeCharacterId && characters.length > 0) {
        const selectedChar = characters.find(c => c.id === profile.activeCharacterId);
        if (selectedChar && selectedChar.prompt) {
            let charDefining = profile.promptConstruction?.characterDefining || '';
            if (charDefining) {
                // Resolve {outfits} placeholder - build list of outfit descriptions
                let outfitsList = '';
                if (selectedChar.outfits && selectedChar.outfits.length > 0) {
                    outfitsList = selectedChar.outfits
                        .filter(o => o.name && o.description)
                        .map(o => `"${o.name}, ${o.description}"`)
                        .join(',\n');
                }
                // Expand once so reference text remains literal, even if it
                // contains dollar signs or another reference placeholder.
                const characterReference = {
                    characterName: selectedChar.name || '',
                    character: selectedChar.prompt,
                    outfits: outfitsList,
                };
                charDefining = charDefining.replace(/\{(characterName|character|outfits)\}/g,
                    (_, key) => characterReference[key]);

                injectionContent += '\n' + charDefining;
            }
        }
    }

    // Resolve user-defined custom macros on the injection content
    if (profile.customMacros && profile.customMacros.length > 0) {
        for (const macro of profile.customMacros) {
            const resolved = resolveCustomMacro(macro);
            injectionContent = injectionContent.replaceAll(`{${macro.id}}`, () => resolved);
        }
    }

    return injectionContent;
}

/**
 * Initializes the detection system by registering event handlers for
 * prompt injection and message-received regex scanning.
 */
export function initDetection() {
    console.log('[IGS] Initializing detection system');

    // Clean up any existing handlers first
    destroyDetection();

    // Handler for injecting prompts into chat completion requests
    promptInjectionHandler = async (eventData) => {
        try {
            const profile = getActiveProfile();
            if (!profile) {
                return;
            }

            if (!profile.prompt || !profile.prompt.enabled) {
                return;
            }

            if (!shouldInjectThisGeneration(profile)) {
                return;
            }

            // Determine injection role from position
            const position = profile.prompt.position || 'deep_system';
            const role = getRoleFromPosition(position);

            const injectionContent = await buildInjectionContent(profile);

            // Build the injection message object
            const injectionMessage = {
                role: role,
                content: injectionContent,
            };

            // Insert into eventData.chat at the specified depth
            const depth = profile.prompt.depth || 0;

            if (depth === 0) {
                eventData.chat.push(injectionMessage);
            } else {
                const spliceIndex = Math.max(0, eventData.chat.length - depth);
                eventData.chat.splice(spliceIndex, 0, injectionMessage);
            }

            console.log('[IGS] Injected prompt at depth', depth, 'with role', role);
        } catch (error) {
            console.error('[IGS] Error in prompt injection handler:', error);
        }
    };

    // Handler for injecting prompts into text completion requests.
    // Text completion sends a single prompt string with no per-message roles
    // or insertion depths, so CHAT_COMPLETION_PROMPT_READY never fires in this
    // mode. GENERATE_AFTER_DATA fires on the text completion path for every
    // backend. When the prompt contains the {{igs_injection}} tag (placed by
    // the user in their prompt configuration), the tag is resolved in place;
    // otherwise the injection is appended to the end of the prompt.
    textCompletionInjectionHandler = async (eventData, dryRun) => {
        try {
            // Skip prompt previews / token counts so they stay accurate and
            // don't consume the frequency counter.
            if (dryRun) {
                return;
            }

            if (typeof eventData.prompt !== 'string') {
                return;
            }

            const tagPresent = hasInjectionTag(eventData.prompt);
            const profile = getActiveProfile();

            // Without an active profile or with injection disabled, remove any
            // leftover tag so the literal text never reaches the model.
            if (!profile || !profile.prompt || !profile.prompt.enabled) {
                if (tagPresent) {
                    eventData.prompt = resolveInjectionTag(eventData.prompt, '');
                }
                return;
            }

            if (!shouldInjectThisGeneration(profile)) {
                // Not this generation's turn: still strip the tag so no
                // literal placeholder leaks into the prompt.
                if (tagPresent) {
                    eventData.prompt = resolveInjectionTag(eventData.prompt, '');
                }
                return;
            }

            const injectionContent = await buildInjectionContent(profile);

            if (tagPresent) {
                eventData.prompt = resolveInjectionTag(eventData.prompt, injectionContent);
                console.log('[IGS] Resolved text completion injection tag');
                return;
            }

            // Fallback for prompts without the tag: append at the end.
            if (injectionContent) {
                eventData.prompt = eventData.prompt
                    ? `${eventData.prompt}\n\n${injectionContent}`
                    : injectionContent;
                console.log('[IGS] Injected prompt into text completion request (appended)');
            }
        } catch (error) {
            console.error('[IGS] Error in text completion injection handler:', error);
        }
    };

    // Handler for detecting image generation tags in received messages
    messageReceivedHandler = (messageIndex) => {
        try {
            const profile = getActiveProfile();
            if (!profile) {
                return;
            }

            if (!profile.settings || profile.settings.insertType === 'disabled') {
                return;
            }

            const context = getContext();
            const chat = context.chat || [];

            // Get the message at the provided index, or fall back to last message
            const message = (typeof messageIndex === 'number' && chat[messageIndex])
                ? chat[messageIndex]
                : chat[chat.length - 1];

            if (!message) {
                return;
            }

            // Skip user messages
            if (message.is_user) {
                return;
            }

            // Parse the detection regex
            const regexStr = profile.settings.regex;
            if (!regexStr) {
                return;
            }

            const regex = regexFromString(regexStr);
            if (!regex) {
                console.log('[IGS] Failed to parse regex:', regexStr);
                return;
            }

            // Ensure global flag for findAll
            const globalRegex = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : regex.flags + 'g');

            // Find all matches in the message text
            const messageText = message.mes || '';
            const allMatches = [...messageText.matchAll(globalRegex)];

            if (allMatches.length === 0) {
                return;
            }

            // Determine the actual message index
            const actualMessageIndex = (typeof messageIndex === 'number')
                ? messageIndex
                : chat.length - 1;

            console.log('[IGS] Found', allMatches.length, 'image tag(s) in message', actualMessageIndex);

            // Use setTimeout to avoid blocking the UI
            setTimeout(async () => {
                try {
                    toastr.info(tr('igs.detection.generating', 'Generating {count} image(s)...', { count: allMatches.length }));

                    for (const match of allMatches) {
                        // Extract prompt from capture group 1
                        const prompt = match[1] || '';
                        const originalTag = match[0];

                        console.log('[IGS] Processing image tag:', originalTag, 'prompt:', prompt);
                        await processImageGeneration(profile, prompt, actualMessageIndex, originalTag);
                    }

                    toastr.success(tr('igs.detection.generated', 'Image(s) generated!'));
                } catch (error) {
                    console.error('[IGS] Error generating images:', error);
                    toastr.error(tr('igs.detection.generationFailed', 'Failed to generate image(s): {message}', { message: error.message }));
                }
            }, 0);
        } catch (error) {
            console.error('[IGS] Error in message received handler:', error);
        }
    };

    // Register event handlers
    eventSource.on(event_types.CHAT_COMPLETION_PROMPT_READY, promptInjectionHandler);
    eventSource.on(event_types.GENERATE_AFTER_DATA, textCompletionInjectionHandler);
    eventSource.on(event_types.MESSAGE_RECEIVED, messageReceivedHandler);

    console.log('[IGS] Detection system initialized');
}

/**
 * Manually scans the latest character message (or at targetIndex) for image tags and runs generation.
 * @param {number|null} targetIndex - The index of the message to scan, or null to auto-scan backward.
 * @returns {string} Status explanation.
 */
export function triggerDetection(targetIndex = null) {
    const profile = getActiveProfile();
    if (!profile) {
        toastr.warning(tr('igs.detection.noActiveProfile', 'No active profile.'));
        return tr('igs.detection.noActiveProfile', 'No active profile.');
    }

    if (!profile.settings || profile.settings.insertType === 'disabled') {
        toastr.warning(tr('igs.detection.disabled', 'Detection is disabled in active profile settings.'));
        return tr('igs.detection.disabledShort', 'Detection is disabled.');
    }

    const context = getContext();
    const chat = context.chat || [];
    if (chat.length === 0) {
        toastr.warning(tr('igs.detection.chatEmpty', 'Chat is empty.'));
        return tr('igs.detection.chatEmpty', 'Chat is empty.');
    }

    let actualIndex = targetIndex;
    if (actualIndex === null) {
        // Scan backwards for the latest assistant/character message
        for (let i = chat.length - 1; i >= 0; i--) {
            if (!chat[i].is_user && !chat[i].is_system) {
                actualIndex = i;
                break;
            }
        }
    }

    if (actualIndex === null || typeof chat[actualIndex] === 'undefined') {
        toastr.warning(tr('igs.detection.noCharacterMessages', 'Could not find any character messages to scan.'));
        return tr('igs.detection.noCharacterMessagesShort', 'No character messages found.');
    }

    const message = chat[actualIndex];
    const regexStr = profile.settings.regex;
    if (!regexStr) {
        toastr.warning(tr('igs.detection.noRegex', 'No detection regex configured.'));
        return tr('igs.detection.noRegexShort', 'No detection regex.');
    }

    const regex = regexFromString(regexStr);
    if (!regex) {
        toastr.error(tr('igs.detection.regexParseFailed', 'Failed to parse detection regex.'));
        return tr('igs.detection.regexParseFailedShort', 'Failed to parse regex.');
    }

    const globalRegex = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : regex.flags + 'g');
    const messageText = message.mes || '';
    const allMatches = [...messageText.matchAll(globalRegex)];

    if (allMatches.length === 0) {
        toastr.info(tr('igs.detection.noTags', 'No image tags found in the latest character message.'));
        return tr('igs.detection.noMatches', 'No matches found.');
    }

    console.log('[IGS] Manual trigger: found', allMatches.length, 'tags in message', actualIndex);
    
    setTimeout(async () => {
        try {
            toastr.info(tr('igs.detection.generating', 'Generating {count} image(s)...', { count: allMatches.length }));
            for (const match of allMatches) {
                const prompt = match[1] || '';
                const originalTag = match[0];
                await processImageGeneration(profile, prompt, actualIndex, originalTag);
            }
            toastr.success(tr('igs.detection.generated', 'Image(s) generated!'));
        } catch (error) {
            console.error('[IGS] Manual trigger error:', error);
            toastr.error(tr('igs.detection.generationFailed', 'Failed to generate image(s): {message}', { message: error.message }));
        }
    }, 0);

    return tr('igs.detection.triggered', 'Triggered detection.');
}

/**
 * Destroys the detection system by removing all registered event handlers.
 */
export function destroyDetection() {
    if (promptInjectionHandler) {
        eventSource.removeListener(event_types.CHAT_COMPLETION_PROMPT_READY, promptInjectionHandler);
        promptInjectionHandler = null;
        console.log('[IGS] Removed prompt injection handler');
    }

    if (textCompletionInjectionHandler) {
        eventSource.removeListener(event_types.GENERATE_AFTER_DATA, textCompletionInjectionHandler);
        textCompletionInjectionHandler = null;
        console.log('[IGS] Removed text completion injection handler');
    }

    if (messageReceivedHandler) {
        eventSource.removeListener(event_types.MESSAGE_RECEIVED, messageReceivedHandler);
        messageReceivedHandler = null;
        console.log('[IGS] Removed message received handler');
    }
}
