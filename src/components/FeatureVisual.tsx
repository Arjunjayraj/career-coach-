import React, { useState } from 'react';

export const FEATURE_IMAGES = {
  welcomeHero: '/src/assets/images/hero_landscape_vista_1796759701581.jpg',
  resume: '/src/assets/images/feature_resume_studio_1796754436515.jpg',
  interview: '/src/assets/images/feature_mock_interview_1796754435317.jpg',
  career: '/src/assets/images/feature_career_explorer_1796754437084.jpg',
  roadmap: '/src/assets/images/feature_learning_roadmap_1796754436177.jpg',
  analytics: '/src/assets/images/feature_skill_analytics_1796754436220.jpg',
  coach: '/src/assets/images/feature_career_coach_1796754435642.jpg',
} as const;

interface FeatureVisualProps {
  src: string;
  alt: string;
  fallbackGradient: string;
  fallbackIcon: React.ComponentType<{ className?: string }>;
  className?: string;
  imgClassName?: string;
}

export function FeatureVisual({
  src,
  alt,
  fallbackGradient,
  fallbackIcon: FallbackIcon,
  className = '',
  imgClassName = '',
}: FeatureVisualProps) {
  const [failed, setFailed] = useState(false);

  if (failed) {
    return (
      <div
        className={`relative overflow-hidden flex items-center justify-center ${fallbackGradient} ${className}`}
        aria-label={alt}
      >
        <FallbackIcon className="w-8 h-8 text-white/90" />
      </div>
    );
  }

  return (
    <div className={`relative overflow-hidden bg-slate-100 dark:bg-slate-800 ${className}`}>
      <img
        src={src}
        alt={alt}
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className={`w-full h-full object-cover ${imgClassName}`}
      />
    </div>
  );
}
