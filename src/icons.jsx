const Icon = ({ children }) => <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>

export const Home = () => <Icon><circle cx="12" cy="12" r="3.2" /><path d="M12 3v3.5M12 17.5V21M3 12h3.5M17.5 12H21" /></Icon>
export const Turn = () => <Icon><path d="M20 12a8 8 0 1 1-2.6-5.9" /><path d="M20.5 3.5v4h-4" /></Icon>
export const Walk = () => <Icon><path d="M8 5.5v13l10.5-6.5z" /></Icon>
export const Film = () => <Icon><path d="M3.5 7h12v10h-12zM15.5 10.5l5-2.5v8l-5-2.5" /></Icon>
export const Ruler = () => <Icon><path d="M2.5 15.5 15.5 2.5l6 6-13 13zM6.5 11.5l2.5 2.5M10 8l2 2M13.5 4.5 16 7" /></Icon>
export const Part = () => <Icon><circle cx="12" cy="12" r="5" /><path d="M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4" /></Icon>
export const Picture = () => <Icon><path d="M4 8h3l1.6-2.4h6.8L17 8h3v11H4z" /><circle cx="12" cy="13.2" r="3.4" /></Icon>
export const Whole = () => <Icon><path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5" /></Icon>
export const Solid = () => <Icon><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9" /></Icon>
export const Bolt = ({ off }) => <Icon><path d="M13 3 6 13.5h5L10 21l8-11h-5.4z" fill={off ? 'none' : 'currentColor'} /></Icon>
export const Mesh = ({ off }) => <Icon><path d="M4 6 13 4l7 8-8 8-8-5z" fill={off ? 'none' : 'currentColor'} fillOpacity="0.35" /><path d="M4 6l8 14M13 4l-1 16M4 15l16-3" /></Icon>
