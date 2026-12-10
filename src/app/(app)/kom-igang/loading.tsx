import { V2PageSkeleton } from "@/components/v2/skeleton";

/** Medan Kom igång hämtas: rubriken och stegen som skeleton direkt vid trycket. */
export default function KomIgangLoading() {
  return <V2PageSkeleton label="Laddar kom igång" main={[5]} />;
}
