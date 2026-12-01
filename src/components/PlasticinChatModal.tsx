/**
 * PlasticinChatModal.tsx — Memcut
 * Embeds the canonical ecosystem chat (https://chat.plasticin.com/?embed=true)
 * directly below the Memcut top bar, matching Ideanite, NanCat, and ArchiMantis 1:1.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from '../contexts/AuthContext';
import {
    PrimaryPlasticinOrgId,
    getPlasticinAuthHeaders,
    resolveCanonicalPlasticinOrgId,
} from '../lib/ecosystemOrgSync';

interface PlasticinChatModalProps {
    isOpen: boolean;
    onClose: () => void;
    onOpenOrgSettings?: () => void;
}

export const PlasticinChatModal: React.FC<PlasticinChatModalProps> = ({ isOpen }) => {
    const { user, profile, activeOrganization } = useAuth();
    const iframeRef = useRef<HTMLIFrameElement | null>(null);
    const isIframeLoadedRef = useRef<boolean>(false);

    const [hostIsMobile, setHostIsMobile] = useState<boolean>(() => {
        if (typeof window === 'undefined') return false;
        return window.innerWidth <= 860;
    });

    useEffect(() => {
        const onResize = () => setHostIsMobile(window.innerWidth <= 860);
        window.addEventListener('resize', onResize);
        return () => window.removeEventListener('resize', onResize);
    }, []);

    const activeOrgId = useMemo(
        () => resolveCanonicalPlasticinOrgId(activeOrganization?.id || PrimaryPlasticinOrgId),
        [activeOrganization?.id]
    );

    const currentUserHandle = useMemo(() => {
        const baseName =
            profile?.username ||
            user?.user_metadata?.username ||
            user?.user_metadata?.user_name ||
            (user?.email ? user.email.split('@')[0] : 'member');
        const clean = String(baseName).replace(/^@+/, '').replace(/[^a-zA-Z0-9_-]/g, '');
        return `@${clean || 'member'}`;
    }, [profile?.username, user]);

    const currentUserDisplayName = useMemo(() => {
        return (
            profile?.display_name ||
            profile?.full_name ||
            user?.user_metadata?.full_name ||
            currentUserHandle.replace(/^@+/, '')
        );
    }, [profile?.display_name, profile?.full_name, user, currentUserHandle]);

    const currentAvatarUrl = useMemo(() => {
        return (
            user?.user_metadata?.avatar_url ||
            user?.user_metadata?.picture ||
            profile?.avatar_url ||
            ''
        );
    }, [user, profile?.avatar_url]);

    const sendEmbedAuth = useCallback(async () => {
        if (!isOpen || !isIframeLoadedRef.current || !iframeRef.current?.contentWindow) return;
        try {
            const authHeaders = await getPlasticinAuthHeaders(false);
            const rawAuth = authHeaders['Authorization'] || '';
            const token = rawAuth.replace(/^Bearer\s+/i, '').trim();
            iframeRef.current.contentWindow.postMessage(
                {
                    type: 'PLASTICIN_EMBED_AUTH',
                    accessToken: token,
                    organizationId: activeOrgId,
                    theme: 'dark',
                    layout: hostIsMobile ? 'mobile' : 'desktop',
                    userProfile: {
                        id: user?.id || '',
                        email: user?.email || '',
                        username: currentUserHandle,
                        displayName: currentUserDisplayName,
                        avatarUrl: currentAvatarUrl,
                    },
                },
                'https://chat.plasticin.com'
            );
        } catch {
            // Ignore postMessage errors while iframe settles
        }
    }, [
        isOpen,
        activeOrgId,
        hostIsMobile,
        user?.id,
        user?.email,
        currentUserHandle,
        currentUserDisplayName,
        currentAvatarUrl,
    ]);

    useEffect(() => {
        if (!isOpen) {
            isIframeLoadedRef.current = false;
            return;
        }
        const handleMessage = (event: MessageEvent) => {
            if (event.origin !== 'https://chat.plasticin.com') return;
            if (event.data?.type === 'PLASTICIN_EMBED_READY') {
                isIframeLoadedRef.current = true;
                sendEmbedAuth();
            }
        };
        const handleSessionChanged = () => {
            sendEmbedAuth();
        };
        window.addEventListener('message', handleMessage);
        window.addEventListener('plasticin_oidc_session_changed', handleSessionChanged);
        return () => {
            window.removeEventListener('message', handleMessage);
            window.removeEventListener('plasticin_oidc_session_changed', handleSessionChanged);
        };
    }, [isOpen, sendEmbedAuth]);

    useEffect(() => {
        if (isOpen) {
            sendEmbedAuth();
        }
    }, [isOpen, sendEmbedAuth]);

    const embedUrl = useMemo(() => {
        const layoutMode = hostIsMobile ? 'mobile' : 'desktop';
        return `https://chat.plasticin.com/?embed=true&theme=dark&layout=${layoutMode}`;
    }, [hostIsMobile]);

    if (!isOpen) return null;

    return (
        <div
            style={{
                flex: 1,
                width: '100%',
                height: '100%',
                minHeight: 0,
                display: 'flex',
                flexDirection: 'column',
                backgroundColor: '#12110F',
                overflow: 'hidden',
            }}
        >
            <iframe
                ref={iframeRef}
                src={embedUrl}
                title="Plasticin Chat"
                onLoad={() => {
                    isIframeLoadedRef.current = true;
                    sendEmbedAuth();
                }}
                allow="camera; microphone; display-capture; clipboard-write; autoplay"
                style={{
                    flex: 1,
                    width: '100%',
                    height: '100%',
                    border: 'none',
                    display: 'block',
                    backgroundColor: '#12110F',
                }}
            />
        </div>
    );
};

export default PlasticinChatModal;
