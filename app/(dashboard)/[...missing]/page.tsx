import { notFound } from 'next/navigation'

/** Catches every address no other route takes, so that the not-found page renders inside the app shell. */
export default function MissingPage() {
  notFound()
}
