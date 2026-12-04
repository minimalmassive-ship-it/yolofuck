import React, { useEffect, useRef } from 'react';
import { Loader2 } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { initiatePlasticinSso } from '../lib/plasticinSso';

export interface PlasticinAppBranding {
    appName: string;
    appTagline: string;
    appGlyphUrl: string;
    appWordmarkUrl?: string;
    originApp: string;
    accentColor?: string;
}

export const DEFAULT_MEMCUT_BRANDING: PlasticinAppBranding = {
    appName: 'Memcut',
    appTagline: 'Daily Spoken-Word Video Journal',
    appGlyphUrl: '/memcut-glyph.png',
    appWordmarkUrl: '/memcut-wordmark.png',
    originApp: 'memcut.com',
    accentColor: '#c8f72c',
};

type AuthStep = 'email' | 'otp' | 'profile' | 'security_review' | 'password_fallback';

export interface PlasticinUniversalAuthScreenProps {
    isOpen: boolean;
    onClose: () => void;
    initialMode?: 'signin' | 'signup';
    initialIdentifier?: string;
    initialStep?: AuthStep;
    branding?: PlasticinAppBranding;
}

export const PlasticinUniversalAuthScreen: React.FC<PlasticinUniversalAuthScreenProps> = ({
    isOpen,
    onClose,
    initialMode = 'signin',
    initialIdentifier,
    branding = DEFAULT_MEMCUT_BRANDING,
}) => {
    const { user } = useAuth();
    const startedRef = useRef(false);

    useEffect(() => {
        if (isOpen && user) {
            onClose();
            return;
        }
        if (!isOpen) {
            startedRef.current = false;
            return;
        }
        if (startedRef.current) return;
        startedRef.current = true;
        initiatePlasticinSso({
            mode: initialMode === 'signup' ? 'signup' : 'signin',
            email: initialIdentifier?.includes('@') ? initialIdentifier : undefined,
        });
    }, [isOpen, user, onClose, initialMode, initialIdentifier]);

    if (!isOpen || user) return null;

    return (
        <div
            style={{
                position: 'fixed',
                inset: 0,
                zIndex: 9999,
                background: 'rgba(18, 17, 15, 0.9)',
                backdropFilter: 'blur(12px)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                padding: '24px',
            }}
        >
            <div
                style={{
                    width: '100%',
                    maxWidth: '400px',
                    background: '#171614',
                    border: '1px solid #33312C',
                    borderRadius: '14px',
                    padding: '28px',
                    textAlign: 'center',
                    color: '#F6F9FC',
                }}
            >
                <img
                    src={branding.appGlyphUrl}
                    alt={branding.appName}
                    style={{ width: '40px', height: '40px', margin: '0 auto 14px', objectFit: 'contain' }}
                />
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px', marginBottom: '10px' }}>
                    <Loader2 size={18} style={{ color: '#C8F931' }} />
                    <span style={{ fontSize: '14px', fontWeight: 600 }}>Connecting to Central Plasticin ID...</span>
                </div>
                <p style={{ fontSize: '12px', color: '#A8A29E', margin: '0 0 16px' }}>
                    Authentication is managed centrally via Plasticin ID.
                </p>
                <button
                    type="button"
                    onClick={onClose}
                    style={{
                        background: 'transparent',
                        border: '1px solid #33312C',
                        color: '#A8A29E',
                        borderRadius: '8px',
                        padding: '6px 12px',
                        fontSize: '12px',
                        cursor: 'pointer',
                    }}
                >
                    Cancel
                </button>
            </div>
        </div>
    );
};

export default PlasticinUniversalAuthScreen;
