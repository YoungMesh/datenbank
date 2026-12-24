// Build-Konfiguration für public/tailwind.css (npm run build:css)
module.exports = {
  content: ['./public/*.{html,js}'],

  theme: {
    extend: {
      colors: {
        cream: '#FBF8F3',
        sand: '#F2EDE4',
        sandBorder: '#E3DACB',
        ink: '#1D1B18',
        muted: '#58524B',
        subtle: '#8A8276',
        bronze: '#9C6B2E',
        bronzeDark: '#7A5322',
        sage: '#4F6B4E'
      },
      fontFamily: {
        serif: ['Fraunces', 'Georgia', 'serif'],
        sans: ['-apple-system', 'BlinkMacSystemFont', 'SF Pro Text', 'system-ui', 'sans-serif']
      }
    }
  }
};