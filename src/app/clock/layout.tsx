import type {Metadata,Viewport} from 'next';
export const metadata:Metadata={title:'Nypun Punch',manifest:'/clock/manifest.webmanifest',robots:{index:false,follow:false},appleWebApp:{capable:true,title:'Nypun Punch'}};
export const viewport:Viewport={width:'device-width',initialScale:1,maximumScale:1,themeColor:'#1e1b4b'};
export default function ClockLayout({children}:{children:React.ReactNode}){return children}
