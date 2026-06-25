export const GOOGLE_AI_API_KEY_PATTERN = /^(?:AIzaSy|AQ)\S{8,}$/;

export const isValidGoogleAiApiKey = (key: string): boolean => {
    return GOOGLE_AI_API_KEY_PATTERN.test(key.trim());
};

export const maskGoogleAiApiKey = (key: string): string => {
    const trimmedKey = key.trim();
    if (!trimmedKey || trimmedKey.length < 8) return '***';

    const prefix = trimmedKey.startsWith('AIzaSy')
        ? 'AIzaSy'
        : trimmedKey.startsWith('AQ')
            ? 'AQ'
            : trimmedKey.substring(0, Math.min(4, trimmedKey.length));

    return `${prefix}...${trimmedKey.slice(-4)}`;
};
