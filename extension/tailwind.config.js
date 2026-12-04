/** @type {import('tailwindcss').Config} */
export default {
  content: ["./src/**/*.{ts,tsx,html}"],
  theme: {
    extend: {
      fontFamily: {
        jp: ['"Noto Sans JP"', '"Yu Gothic UI"', '"Meiryo"', "system-ui", "sans-serif"],
      },
      fontSize: {
        xs: ["12px", { lineHeight: "16px" }],
        sm: ["13px", { lineHeight: "18px" }],
        base: ["15px", { lineHeight: "22px" }],
        lg: ["18px", { lineHeight: "26px" }],
        xl: ["22px", { lineHeight: "32px" }],
        "2xl": ["26px", { lineHeight: "36px" }],
      },
      spacing: {
        1: "4px",
        2: "8px",
        3: "12px",
        4: "16px",
        5: "20px",
        6: "24px",
      },
      borderRadius: {
        md: "6px",
        lg: "10px",
        xl: "12px",
      },
    },
  },
  plugins: [],
};
