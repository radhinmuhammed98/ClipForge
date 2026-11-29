import React from 'react';
import { Sidebar } from './Sidebar';
import { X } from 'lucide-react';
import { WorkerHealthSummary } from '../../types';

export interface MobileNavProps {
  isOpen: boolean;
  onClose: () => void;
  currentPath: string;
  onNavigate: (path: string) => void;
  onOpenAuthModal?: () => void;
  projectCount?: number;
  clipCount?: number;
  totalStorageBytes?: number;
  workerHealth?: WorkerHealthSummary;
}

export const MobileNav: React.FC<MobileNavProps> = ({
  isOpen,
  onClose,
  currentPath,
  onNavigate,
  onOpenAuthModal,
  projectCount,
  clipCount,
  totalStorageBytes,
  workerHealth,
}) => {
  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 lg:hidden">
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-charcoal-950/80 backdrop-blur-sm transition-opacity"
        onClick={onClose}
      />

      {/* Drawer */}
      <div className="fixed inset-y-0 left-0 w-72 bg-charcoal-900 border-r border-charcoal-800 shadow-2xl flex flex-col z-10">
        <div className="absolute top-4 right-3 z-20">
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-charcoal-400 hover:text-white hover:bg-charcoal-800"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
        <Sidebar
          currentPath={currentPath}
          onNavigate={onNavigate}
          onCloseMobile={onClose}
          onOpenAuthModal={onOpenAuthModal}
          projectCount={projectCount}
          clipCount={clipCount}
          totalStorageBytes={totalStorageBytes}
          workerHealth={workerHealth}
          className="w-full h-full border-r-0"
        />
      </div>
    </div>
  );
};
